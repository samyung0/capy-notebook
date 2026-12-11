package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/obs"
)

func newCreditsTestUser(t *testing.T, s *Store) string {
	t.Helper()
	ctx := context.Background()
	id := uid("u_cred")
	if _, err := s.pool.Exec(ctx, `INSERT INTO users (id, name, email, plan_tier)
		VALUES ($1, 'Credits Test', $2, $3)`, id, fmt.Sprintf("%s@example.test", id), PlanFree); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = s.pool.Exec(context.Background(), `DELETE FROM users WHERE id=$1`, id)
	})
	return id
}

// beginIngestSpend opens an ingest session in its own transaction, as the
// enqueueing paths do inside theirs.
func beginIngestSpend(ctx context.Context, s *Store, actorUserID, workspaceID string) (string, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return "", err
	}
	defer tx.Rollback(ctx)
	id, err := s.beginIngestSpendTx(ctx, tx, actorUserID, workspaceID)
	if err != nil {
		return "", err
	}
	return id, tx.Commit(ctx)
}

func platformSessionRates() (TokenRates, TokenRates) {
	return TokenRates{Model: models.Ref{ProviderSlug: "test", ModelSlug: "test-llm"}, ModelVersion: 1},
		TokenRates{Model: models.Ref{ProviderSlug: "test", ModelSlug: "test-embed"}, ModelVersion: 1}
}

func mustBeginPlatformSession(t *testing.T, ctx context.Context, s *Store, userID string) string {
	t.Helper()
	llm, embed := platformSessionRates()
	id, err := s.BeginProviderSession(
		ctx, userID, "", SurfaceChat, llm, embed, "",
	)
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func mustBalance(t *testing.T, s *Store, userID string) CreditUsage {
	t.Helper()
	usage, err := s.CreditBalance(context.Background(), userID)
	if err != nil {
		t.Fatal(err)
	}
	return usage
}

func eventCount(t *testing.T, s *Store, userID, reservationID string) int64 {
	t.Helper()
	var n int64
	err := s.pool.QueryRow(context.Background(), `
		SELECT count(*) FROM usage_events
		WHERE actor_user_id=$1 AND reservation_id=$2`, userID, reservationID).Scan(&n)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func mustInsertProviderCall(
	t *testing.T,
	s *Store,
	sessionID string,
	call ProviderCallUsage,
) {
	t.Helper()
	ctx := context.Background()
	if call.Purpose == "terminal" {
		if _, err := s.pool.Exec(ctx, `UPDATE provider_sessions
			SET terminal_call_id=$2 WHERE id=$1`, sessionID, call.CallID); err != nil {
			t.Fatal(err)
		}
	}
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO provider_calls
			(id, reservation_id, actor_user_id, kind, purpose, thinking)
		SELECT $2, id, actor_user_id, $3, $4, $5
		FROM provider_sessions WHERE id=$1`,
		sessionID, call.CallID, call.Kind, call.Purpose, call.Thinking)
	if err != nil {
		t.Fatal(err)
	}
	if tag.RowsAffected() != 1 {
		t.Fatalf("provider session %q was not found", sessionID)
	}
}

func TestProviderSessionSettlesEachCallOnceAndReportsTerminalState(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	limit := mustPlanLimits(t, s, PlanFree).CreditMicros
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits (user_id, reserved_micros, purchased_micros)
		VALUES ($1, $2, 0)`, userID, limit-1); err != nil {
		t.Fatal(err)
	}
	llmCfg, err := reg.Get(ctx, models.Ref{ProviderSlug: "deepseek", ModelSlug: "deepseek-flash"}, 1)
	if err != nil {
		t.Fatal(err)
	}
	llm := RatesFromConfig(llmCfg)
	embed := TokenRates{Model: models.Ref{ProviderSlug: "deepinfra", ModelSlug: "Qwen/Qwen3-Embedding-4B"}, ModelVersion: 1}
	sessionID, err := s.BeginProviderSession(
		ctx,
		userID,
		"",
		SurfaceChat,
		llm,
		embed,
		"",
	)
	if err != nil {
		t.Fatal(err)
	}

	first := ProviderCallUsage{
		CallID:      "pc_1",
		Kind:        KindLLM,
		Purpose:     "agent",
		Thinking:    models.ThinkingHigh,
		Provider:    "deepseek",
		Model:       "deepseek-v4-flash",
		InputTokens: 1,
		ServedBy:    "DigitalOcean",
	}
	if _, err := s.SettleProviderCall(ctx, sessionID, first); !errors.Is(
		err,
		ErrProviderCallConflict,
	) {
		t.Fatalf("settlement without authorized stub: %v", err)
	}
	mustInsertProviderCall(t, s, sessionID, first)
	settlement, err := s.SettleProviderCall(ctx, sessionID, first)
	if err != nil {
		t.Fatal(err)
	}
	if !settlement.CreditsExhausted || !settlement.TerminalCallAllowed {
		t.Fatalf("first settlement = %#v", settlement)
	}
	var callThinking, eventThinking, servedBy string
	if err := s.pool.QueryRow(ctx,
		`SELECT thinking FROM provider_calls WHERE id=$1`, first.CallID,
	).Scan(&callThinking); err != nil {
		t.Fatal(err)
	}
	if err := s.pool.QueryRow(ctx,
		`SELECT thinking, COALESCE(metadata->>'servedBy', '') FROM usage_events WHERE provider_call_id=$1`,
		first.CallID,
	).Scan(&eventThinking, &servedBy); err != nil {
		t.Fatal(err)
	}
	if callThinking != models.ThinkingHigh || eventThinking != models.ThinkingHigh {
		t.Fatalf("call thinking = %q, event thinking = %q", callThinking, eventThinking)
	}
	if servedBy != "DigitalOcean" {
		t.Fatalf("event servedBy = %q", servedBy)
	}
	balance := mustBalance(t, s, userID)
	used := balance.UsedMicros
	if used >= limit || balance.ReservedMicros != limit-1 {
		t.Fatalf("post-call balance = %#v, want used below limit and reservation retained", balance)
	}
	duplicate, err := s.SettleProviderCall(ctx, sessionID, first)
	if err != nil {
		t.Fatal(err)
	}
	if !duplicate.Duplicate || mustBalance(t, s, userID).UsedMicros != used {
		t.Fatalf("duplicate settlement = %#v", duplicate)
	}

	embeddingCall := ProviderCallUsage{
		CallID:      "pc_embed",
		Kind:        KindEmbedding,
		Purpose:     "embedding",
		Provider:    "deepinfra",
		Model:       "Qwen/Qwen3-Embedding-4B",
		InputTokens: 20,
	}
	mustInsertProviderCall(t, s, sessionID, embeddingCall)
	embedding, err := s.SettleProviderCall(ctx, sessionID, embeddingCall)
	if err != nil {
		t.Fatal(err)
	}
	if !embedding.CreditsExhausted || !embedding.TerminalCallAllowed {
		t.Fatalf("embedding settlement = %#v", embedding)
	}
	if mustBalance(t, s, userID).UsedMicros != used {
		t.Fatal("query embedding changed actor credits")
	}
	terminalCall := ProviderCallUsage{
		CallID:       "pc_terminal",
		Kind:         KindLLM,
		Purpose:      "terminal",
		Thinking:     models.ThinkingInstant,
		Provider:     "deepseek",
		Model:        "deepseek-v4-flash",
		OutputTokens: 1,
	}
	mustInsertProviderCall(t, s, sessionID, terminalCall)
	terminal, err := s.SettleProviderCall(ctx, sessionID, terminalCall)
	if err != nil {
		t.Fatal(err)
	}
	if !terminal.CreditsExhausted || terminal.TerminalCallAllowed {
		t.Fatalf("terminal settlement = %#v", terminal)
	}
	if err := s.SettleCredits(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	if n := eventCount(t, s, userID, sessionID); n != 3 {
		t.Fatalf("provider call rows = %d, want 3", n)
	}
}

func TestRerankSettlesAtZeroCreditsUnderTheRerankerRow(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	llm, _ := platformSessionRates()
	embed := TokenRates{Model: models.Ref{ProviderSlug: "deepinfra", ModelSlug: "Qwen/Qwen3-Embedding-4B"}, ModelVersion: 1}
	sessionID, err := s.BeginProviderSession(
		ctx, userID, "", SurfaceChat, llm, embed, "",
	)
	if err != nil {
		t.Fatal(err)
	}
	call := ProviderCallUsage{
		CallID:       "pc_rerank",
		Kind:         KindRerank,
		Purpose:      KindRerank,
		Provider:     "alibaba",
		Model:        "qwen3-rerank",
		InputTokens:  9000,
		ModelVersion: 1,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if _, err := s.SettleProviderCall(ctx, sessionID, call); err != nil {
		t.Fatal(err)
	}
	if replay, err := s.SettleProviderCall(ctx, sessionID, call); err != nil || !replay.Duplicate {
		t.Fatalf("replay = %#v, %v", replay, err)
	}
	// Each refusal has its own open call row, so only the rule under test stops it.
	unversioned := call
	unversioned.CallID, unversioned.ModelVersion = "pc_rerank_unversioned", 0
	versionedEmbedding := call
	versionedEmbedding.CallID, versionedEmbedding.Kind, versionedEmbedding.Purpose =
		"pc_embed_versioned", KindEmbedding, KindEmbedding
	versionedEmbedding.Provider, versionedEmbedding.Model = "deepinfra", "Qwen/Qwen3-Embedding-4B"
	notReranker := call
	notReranker.CallID, notReranker.Provider, notReranker.Model = "pc_rerank_embedder", "deepinfra", "Qwen/Qwen3-Embedding-4B"
	for _, tc := range []struct {
		call ProviderCallUsage
		want string
	}{
		{unversioned, "catalog version"},
		{versionedEmbedding, "catalog version"},
		{notReranker, "not a reranker"},
	} {
		mustInsertProviderCall(t, s, sessionID, tc.call)
		if _, err := s.SettleProviderCall(ctx, sessionID, tc.call); err == nil ||
			!strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s settled with %v, want %q", tc.call.CallID, err, tc.want)
		}
	}
	var version int
	var credits int64
	if err := s.pool.QueryRow(ctx, `
		SELECT model_version, credit_micros FROM usage_events WHERE provider_call_id=$1`,
		call.CallID).Scan(&version, &credits); err != nil {
		t.Fatal(err)
	}
	// Detailed usage renders each row's kind and providerSlug/modelSlug.
	page, err := s.ListUsageEvents(ctx, userID, UsageEventParams{})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || version != 1 || credits != 0 ||
		page.Items[0].Kind != KindRerank ||
		page.Items[0].ProviderSlug != "alibaba" ||
		page.Items[0].ModelSlug != "qwen3-rerank" {
		t.Fatalf("rerank usage = v%d %d credits, events %#v", version, credits, page.Items)
	}
}

// An account chat's session has no embedding pin: each query embedding names
// its own and is labeled with it, at zero credits (Epo 2026-10-27).
func TestPinlessSessionLabelsEachEmbeddingWithItsPin(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	llm, _ := platformSessionRates()
	sessionID, err := s.BeginProviderSession(ctx, userID, "", SurfaceChat, llm, TokenRates{}, "")
	if err != nil {
		t.Fatal(err)
	}
	call := ProviderCallUsage{
		CallID: "pc_account_embed", Kind: KindEmbedding, Purpose: KindEmbedding,
		Provider: "deepinfra", Model: "Qwen/Qwen3-Embedding-4B", InputTokens: 20, ModelVersion: 1,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if _, err := s.SettleProviderCall(ctx, sessionID, call); err != nil {
		t.Fatal(err)
	}
	if replay, err := s.SettleProviderCall(ctx, sessionID, call); err != nil || !replay.Duplicate {
		t.Fatalf("replay = %#v, %v", replay, err)
	}
	unnamed := call
	unnamed.CallID, unnamed.ModelVersion = "pc_account_embed_unnamed", 0
	mustInsertProviderCall(t, s, sessionID, unnamed)
	if _, err := s.SettleProviderCall(ctx, sessionID, unnamed); err == nil || !strings.Contains(err.Error(), "catalog version") {
		t.Fatalf("an unnamed embedding on a pinless session settled with %v", err)
	}
	var model string
	var version int
	var credits int64
	if err := s.pool.QueryRow(ctx, `SELECT catalog_model_slug, model_version, credit_micros FROM usage_events
		WHERE provider_call_id=$1`, call.CallID).Scan(&model, &version, &credits); err != nil {
		t.Fatal(err)
	}
	if model != "Qwen/Qwen3-Embedding-4B" || version != 1 || credits != 0 {
		t.Fatalf("embedding usage = %s v%d %d credits", model, version, credits)
	}
}

// A search_web call is priced by the web_search rate (1.8 credits): a search
// with results is one unit, an empty one is free, and only a search settles
// units (decision 2026-10-24).
func TestWebSearchChargesOnlyASearchWithResults(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	sessionID := mustBeginPlatformSession(t, ctx, s, userID)
	before := mustBalance(t, s, userID)
	found := ProviderCallUsage{
		CallID: "pc_web_found", Kind: KindWebSearch, Purpose: "agent",
		Provider: "deepseek", Model: "search", Units: 1, Unit: "search",
	}
	empty := found
	empty.CallID, empty.Units = "pc_web_empty", 0
	for _, call := range []ProviderCallUsage{found, empty} {
		mustInsertProviderCall(t, s, sessionID, call)
		if _, err := s.SettleProviderCall(ctx, sessionID, call); err != nil {
			t.Fatal(err)
		}
	}
	if replay, err := s.SettleProviderCall(ctx, sessionID, found); err != nil || !replay.Duplicate {
		t.Fatalf("replay = %#v, %v", replay, err)
	}
	changed := found
	changed.Units = 0
	if _, err := s.SettleProviderCall(ctx, sessionID, changed); !errors.Is(err, ErrProviderCallConflict) {
		t.Fatalf("a replay with other units settled: %v", err)
	}
	for _, bad := range []ProviderCallUsage{
		{CallID: "pc_web_two", Kind: KindWebSearch, Purpose: "agent", Units: 2, Unit: "search"},
		{CallID: "pc_web_tokens", Kind: KindWebSearch, Purpose: "agent", Units: 1, Unit: "search", InputTokens: 5},
		{CallID: "pc_llm_units", Kind: KindLLM, Purpose: "agent", Thinking: "high", Units: 1},
	} {
		if _, err := s.SettleProviderCall(ctx, sessionID, bad); !errors.Is(err, ErrInvalidProviderCall) {
			t.Fatalf("%s settled: %v", bad.CallID, err)
		}
	}
	rows, err := s.pool.Query(ctx, `
		SELECT provider_call_id, units, unit, credit_micros FROM usage_events
		 WHERE reservation_id=$1 ORDER BY provider_call_id`, sessionID)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []string
	for rows.Next() {
		var id, unit string
		var units, credits int64
		if err := rows.Scan(&id, &units, &unit, &credits); err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprintf("%s %d %s %d", id, units, unit, credits))
	}
	want := []string{"pc_web_empty 0 search 0", "pc_web_found 1 search 1800000"}
	if strings.Join(got, "; ") != strings.Join(want, "; ") {
		t.Fatalf("usage = %v, want %v", got, want)
	}
	if spent := mustBalance(t, s, userID).UsedMicros - before.UsedMicros; spent != 1_800_000 {
		t.Fatalf("spent %d micros, want 1800000", spent)
	}
}

// Migration 0112's MiniMax row carries Together's list price at 2,000 micros
// per dollar per million tokens, vision and the chat temperature (Q224).
func TestMiniMaxJoinsTheChatChoicesAtItsListPrice(t *testing.T) {
	s := openAccessTestStore(t)
	var ok bool
	if err := s.pool.QueryRow(context.Background(), `
		SELECT micros_per_input_token=300 AND micros_per_cached_input_token=30
		   AND micros_per_output_token=1200 AND slots=ARRAY['chat']
		   AND capabilities=ARRAY['vision'] AND params->>'temperature'='0.2'
		  FROM model_configs
		 WHERE provider_slug='openrouter' AND model_slug='minimax/minimax-m3.1-flash'
		   AND enabled`).Scan(&ok); err != nil || !ok {
		t.Fatalf("MiniMax row: %v, %v", ok, err)
	}
}

func TestListUsageEventsPagesNewestFirst(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	// Two rows share a timestamp so the id tiebreak is what keeps paging exact.
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO usage_events (actor_user_id, kind, surface, credit_micros, created_at) VALUES
		($1, 'llm', 'chat', 1, '2026-09-01T00:00:00Z'),
		($1, 'llm', 'chat', 2, '2026-09-02T00:00:00Z'),
		($1, 'llm', 'generate', 3, '2026-09-02T00:00:00Z')`, userID); err != nil {
		t.Fatal(err)
	}
	first, err := s.ListUsageEvents(ctx, userID, UsageEventParams{Limit: 2})
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.ListUsageEvents(ctx, userID, UsageEventParams{Limit: 2, Before: first.Next})
	if err != nil {
		t.Fatal(err)
	}
	var got []int64
	for _, ev := range append(first.Items, second.Items...) {
		got = append(got, ev.CreditMicros)
	}
	if fmt.Sprint(got) != "[3 2 1]" || first.Next == "" || second.Next != "" {
		t.Fatalf("pages = %v, next %q then %q", got, first.Next, second.Next)
	}
	if _, err := s.ListUsageEvents(ctx, userID, UsageEventParams{Limit: 2, Before: "not-a-cursor"}); !errors.Is(err, ErrInvalidCursor) {
		t.Fatalf("bad cursor error = %v", err)
	}
}

func TestListUsageEventsPagesBySortColumn(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	// Equal token counts tie-break on created_at in the same direction.
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO usage_events (actor_user_id, kind, surface, input_tokens, output_tokens,
			catalog_provider_slug, catalog_model_slug, credit_micros, created_at) VALUES
		($1, 'llm', 'chat', 10, 5, 'zai', 'glm|5', 1, '2026-09-01T00:00:00Z'),
		($1, 'llm', 'chat', 100, 0, 'deepinfra', 'qwen', 2, '2026-09-02T00:00:00Z'),
		($1, 'llm', 'chat', 15, 0, 'anthropic', 'claude', 3, '2026-09-03T00:00:00Z')`, userID); err != nil {
		t.Fatal(err)
	}
	walk := func(sort string, ascending bool) string {
		var got []int64
		before := ""
		for {
			page, err := s.ListUsageEvents(ctx, userID, UsageEventParams{Sort: sort, Ascending: ascending, Limit: 1, Before: before})
			if err != nil {
				t.Fatalf("%s: %v", sort, err)
			}
			for _, ev := range page.Items {
				got = append(got, ev.CreditMicros)
			}
			if before = page.Next; before == "" {
				return fmt.Sprint(got)
			}
		}
	}
	for _, c := range []struct {
		sort      string
		ascending bool
		want      string
	}{
		{"tokens", false, "[2 3 1]"},
		{"tokens", true, "[1 3 2]"},
		{"model", true, "[3 2 1]"},
		{"credits", false, "[3 2 1]"},
		{"date", true, "[1 2 3]"},
	} {
		if got := walk(c.sort, c.ascending); got != c.want {
			t.Fatalf("%s asc=%v = %s, want %s", c.sort, c.ascending, got, c.want)
		}
	}
}

// Every model session is platform-paid (Q290): it passes admission and is
// stored with the payer whose calls settlement charges.
func TestModelSessionIsPlatformPaid(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	sessionID := mustBeginPlatformSession(t, ctx, s, userID)
	var paidBy string
	if err := s.pool.QueryRow(ctx, `SELECT paid_by FROM provider_sessions WHERE id=$1`, sessionID).
		Scan(&paidBy); err != nil {
		t.Fatal(err)
	}
	if paidBy != models.PaidByPlatform {
		t.Fatalf("paid_by = %q", paidBy)
	}
}

func TestClosedProviderSessionAcceptsLateReceiptWithoutContinuation(t *testing.T) {
	s := openAccessTestStore(t)
	const traceID = "0123456789abcdef0123456789abcdef"
	ctx := obs.WithTrace(context.Background(), traceID, "0123456789abcdef")
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	limit := mustPlanLimits(t, s, PlanFree).CreditMicros
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits (user_id, used_micros, purchased_micros)
		VALUES ($1, $2, 0)`, userID, limit-1); err != nil {
		t.Fatal(err)
	}
	llmCfg, err := reg.Get(ctx, models.Ref{ProviderSlug: "deepseek", ModelSlug: "deepseek-flash"}, 1)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, err := s.BeginProviderSession(
		ctx,
		userID,
		"",
		SurfaceChat,
		RatesFromConfig(llmCfg),
		TokenRates{Model: models.Ref{ProviderSlug: "deepinfra", ModelSlug: "Qwen/Qwen3-Embedding-4B"}, ModelVersion: 1},
		"",
	)
	if err != nil {
		t.Fatal(err)
	}
	call := ProviderCallUsage{
		CallID:      "pc_late",
		Kind:        KindLLM,
		Purpose:     "agent",
		Thinking:    models.ThinkingInstant,
		Provider:    "deepseek",
		Model:       "deepseek-v4-flash",
		InputTokens: 1,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if err := s.ReleaseCredits(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	settlement, err := s.SettleProviderCall(ctx, sessionID, call)
	if err != nil {
		t.Fatal(err)
	}
	if !settlement.CreditsExhausted || settlement.TerminalCallAllowed {
		t.Fatalf("late settlement = %#v", settlement)
	}
	duplicate, err := s.SettleProviderCall(ctx, sessionID, call)
	if err != nil {
		t.Fatal(err)
	}
	if !duplicate.Duplicate || duplicate.TerminalCallAllowed {
		t.Fatalf("late duplicate = %#v", duplicate)
	}
	if n := eventCount(t, s, userID, sessionID); n != 1 {
		t.Fatalf("late provider call rows = %d, want 1", n)
	}
	var recordedTrace string
	if err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(trace_id, '') FROM usage_events
		WHERE reservation_id=$1 AND provider_call_id=$2`,
		sessionID, call.CallID,
	).Scan(&recordedTrace); err != nil {
		t.Fatal(err)
	}
	if recordedTrace != traceID {
		t.Fatalf("late receipt trace = %q, want %q", recordedTrace, traceID)
	}
}

func providerCallStatus(t *testing.T, s *Store, callID string) (status string, credits int64) {
	t.Helper()
	err := s.pool.QueryRow(context.Background(), `
		SELECT status, credit_micros FROM provider_calls WHERE id=$1`,
		callID).Scan(&status, &credits)
	if err != nil {
		t.Fatal(err)
	}
	return status, credits
}

func TestBeginProviderSessionRejectsWhenUsedOrReservedAtLimit(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	limit := mustPlanLimits(t, s, PlanFree).CreditMicros
	llm, embed := platformSessionRates()

	usedID := newCreditsTestUser(t, s)
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits (user_id, used_micros, purchased_micros)
		VALUES ($1, $2, 0)`, usedID, limit); err != nil {
		t.Fatal(err)
	}
	_, err := s.BeginProviderSession(
		ctx, usedID, "", SurfaceChat, llm, embed, "",
	)
	var usedExhausted *CreditsExhaustedError
	if !errors.As(err, &usedExhausted) {
		t.Fatalf("used at limit: %v", err)
	}

	reservedID := newCreditsTestUser(t, s)
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits
		(user_id, used_micros, reserved_micros, purchased_micros) VALUES ($1, 0, $2, 0)`, reservedID, limit); err != nil {
		t.Fatal(err)
	}
	_, err = s.BeginProviderSession(
		ctx, reservedID, "", SurfaceChat, llm, embed, "",
	)
	var reservedExhausted *CreditsExhaustedError
	if !errors.As(err, &reservedExhausted) {
		t.Fatalf("reserved at limit: %v", err)
	}
	if reservedExhausted.ReservedMicros != limit {
		t.Fatalf("reserved error reserved=%d, want %d", reservedExhausted.ReservedMicros, limit)
	}
}

func TestBeginProviderSessionCapsOpenLeases(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	llm, embed := platformSessionRates()

	start := make(chan struct{})
	var wg sync.WaitGroup
	var mu sync.Mutex
	var ids []string
	var errs []error
	for range ConcurrentLLMLeases + 1 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			id, err := s.BeginProviderSession(
				ctx, userID, "", SurfaceChat, llm, embed, "",
			)
			mu.Lock()
			defer mu.Unlock()
			if err != nil {
				errs = append(errs, err)
				return
			}
			ids = append(ids, id)
		}()
	}
	close(start)
	wg.Wait()

	if len(ids) != ConcurrentLLMLeases || len(errs) != 1 {
		t.Fatalf("concurrent begin: %d succeeded, %d failed, want %d and 1",
			len(ids), len(errs), ConcurrentLLMLeases)
	}
	if !errors.Is(errs[0], ErrTooManyLLMLeases) {
		t.Fatalf("losing begin error = %v, want ErrTooManyLLMLeases", errs[0])
	}
	got := mustBalance(t, s, userID)
	if got.ReservedMicros != 0 {
		t.Fatalf("reserved=%d, want 0", got.ReservedMicros)
	}
}

// A voice clip's reserved session neither takes one of the LLM leases nor
// counts against them: five open chat streams leave the microphone working,
// and an open clip leaves room for five streams.
func TestReservedSessionTakesNoLLMLease(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	llm, embed := platformSessionRates()
	if _, err := s.BeginReservedSession(ctx, userID, "", SurfaceChat, 2_000_000); err != nil {
		t.Fatalf("first clip: %v", err)
	}
	for i := range ConcurrentLLMLeases {
		if _, err := s.BeginProviderSession(ctx, userID, "", SurfaceChat, llm, embed, ""); err != nil {
			t.Fatalf("stream %d beside a clip: %v", i, err)
		}
	}
	if _, err := s.BeginProviderSession(ctx, userID, "", SurfaceChat, llm, embed, ""); !errors.Is(err, ErrTooManyLLMLeases) {
		t.Fatalf("sixth stream: %v, want ErrTooManyLLMLeases", err)
	}
	if _, err := s.BeginReservedSession(ctx, userID, "", SurfaceChat, 2_000_000); err != nil {
		t.Fatalf("clip beside five streams: %v", err)
	}
}

// An MCP search's session opens beside five chat streams and leaves room for
// them, and its query embedding settles under the mcp surface at zero
// credits. MCP spends no credits (Epo 2026-12-08), so a user whose credits
// are used up still opens one.
func TestMCPSessionTakesNoLeaseAndSettlesAsMCP(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	llm, embed := platformSessionRates()
	sessionID, err := s.BeginMCPSession(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	for i := range ConcurrentLLMLeases {
		if _, err := s.BeginProviderSession(ctx, userID, "", SurfaceChat, llm, embed, ""); err != nil {
			t.Fatalf("stream %d beside an MCP search: %v", i, err)
		}
	}
	if _, err := s.BeginMCPSession(ctx, userID); err != nil {
		t.Fatalf("MCP search beside five streams: %v", err)
	}
	call := ProviderCallUsage{
		CallID: "pc_mcp_embed", Kind: KindEmbedding, Purpose: KindEmbedding,
		Provider: "deepinfra", Model: "Qwen/Qwen3-Embedding-4B", InputTokens: 20, ModelVersion: 1,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if _, err := s.SettleProviderCall(ctx, sessionID, call); err != nil {
		t.Fatal(err)
	}
	if err := s.SettleCredits(ctx, sessionID); err != nil {
		t.Fatal(err)
	}
	var surface, status string
	var credits int64
	if err := s.pool.QueryRow(ctx, `SELECT e.surface, e.credit_micros, p.status FROM usage_events e
		JOIN provider_sessions p ON p.id = e.reservation_id WHERE e.provider_call_id=$1`,
		call.CallID).Scan(&surface, &credits, &status); err != nil {
		t.Fatal(err)
	}
	if surface != SurfaceMCP || credits != 0 || status != "settled" {
		t.Fatalf("MCP embedding = %s at %d credits on a %s session", surface, credits, status)
	}

	usedID := newCreditsTestUser(t, s)
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits (user_id, used_micros, purchased_micros)
		VALUES ($1, $2, 0)`, usedID, mustPlanLimits(t, s, PlanFree).CreditMicros); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BeginMCPSession(ctx, usedID); err != nil {
		t.Fatalf("MCP search with credits used up: %v", err)
	}
}

func TestSweepThenLateProviderCallChargesOnce(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	llmCfg, err := reg.Get(ctx, models.Ref{ProviderSlug: "deepseek", ModelSlug: "deepseek-flash"}, 1)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, err := s.BeginProviderSession(
		ctx,
		userID,
		"",
		SurfaceChat,
		RatesFromConfig(llmCfg),
		TokenRates{Model: models.Ref{ProviderSlug: "deepinfra", ModelSlug: "Qwen/Qwen3-Embedding-4B"}, ModelVersion: 1},
		"",
	)
	if err != nil {
		t.Fatal(err)
	}
	call := ProviderCallUsage{
		CallID:      "pc_swept",
		Kind:        KindLLM,
		Purpose:     "agent",
		Thinking:    models.ThinkingInstant,
		Provider:    "deepseek",
		Model:       "deepseek-v4-flash",
		InputTokens: 1,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if _, err := s.pool.Exec(ctx, `UPDATE provider_sessions
		SET expires_at = now() - interval '1 second' WHERE id=$1`, sessionID); err != nil {
		t.Fatal(err)
	}

	released, err := s.SweepExpiredReservations(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if released < 1 {
		t.Fatalf("sweeper released %d, want at least this reservation", released)
	}
	afterSweep := mustBalance(t, s, userID)
	if afterSweep.ReservedMicros != 0 || afterSweep.UsedMicros != 0 {
		t.Fatalf("after sweep: used=%d reserved=%d, want both 0",
			afterSweep.UsedMicros, afterSweep.ReservedMicros)
	}

	settlement, err := s.SettleProviderCall(ctx, sessionID, call)
	if err != nil {
		t.Fatal(err)
	}
	if settlement.TerminalCallAllowed {
		t.Fatalf("swept session must not continue: %#v", settlement)
	}
	duplicate, err := s.SettleProviderCall(ctx, sessionID, call)
	if err != nil {
		t.Fatal(err)
	}
	if !duplicate.Duplicate {
		t.Fatalf("late duplicate = %#v", duplicate)
	}
	if n := eventCount(t, s, userID, sessionID); n != 1 {
		t.Fatalf("ledger rows = %d, want 1", n)
	}
	var sessionStatus string
	if err := s.pool.QueryRow(ctx, `SELECT status FROM provider_sessions WHERE id=$1`,
		sessionID).Scan(&sessionStatus); err != nil {
		t.Fatal(err)
	}
	if sessionStatus != "settled" {
		t.Fatalf("late receipt session=%q, want settled", sessionStatus)
	}
}

// A settled call's capacity lease goes in its settlement transaction, so the
// AI process makes no round trip of its own to free it (security regression:
// rate-limit audit M13, Q298).
func TestSettlementFreesTheCallsCapacityLease(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	userID := newCreditsTestUser(t, s)
	llmCfg, err := reg.Get(ctx, models.Ref{ProviderSlug: "deepseek", ModelSlug: "deepseek-flash"}, 1)
	if err != nil {
		t.Fatal(err)
	}
	sessionID, err := s.BeginProviderSession(
		ctx,
		userID,
		"",
		SurfaceChat,
		RatesFromConfig(llmCfg),
		TokenRates{Model: models.Ref{ProviderSlug: "deepinfra", ModelSlug: "Qwen/Qwen3-Embedding-4B"}, ModelVersion: 1},
		"",
	)
	if err != nil {
		t.Fatal(err)
	}
	call := ProviderCallUsage{
		CallID:      "pc_leased",
		Kind:        KindLLM,
		Purpose:     "agent",
		Thinking:    models.ThinkingInstant,
		Provider:    "deepseek",
		Model:       "deepseek-v4-flash",
		InputTokens: 1,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO provider_capacity_leases (id, provider, units, expires_at)
		VALUES ($1, 'deepseek:deepseek-v4-flash', 1, now() + interval '1 minute'),
		       ('pc_running', 'deepseek:deepseek-v4-flash', 1, now() + interval '1 minute')`,
		call.CallID); err != nil {
		t.Fatal(err)
	}

	if _, err := s.SettleProviderCall(ctx, sessionID, call); err != nil {
		t.Fatal(err)
	}
	var leases []string
	rows, err := s.pool.Query(ctx, `SELECT id FROM provider_capacity_leases
		WHERE id IN ($1, 'pc_running') ORDER BY id`, call.CallID)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatal(err)
		}
		leases = append(leases, id)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(leases) != 1 || leases[0] != "pc_running" {
		t.Fatalf("leases after settlement = %v, want only the running call's", leases)
	}
}

func TestSweepAbandonsOnlyProviderCallsPastReceiptDeadline(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	sessionID, err := beginIngestSpend(ctx, s, userID, "")
	if err != nil {
		t.Fatal(err)
	}
	pastID := "pc_receipt_expired"
	futureID := "pc_receipt_waiting"
	for _, callID := range []string{pastID, futureID} {
		if _, err := s.pool.Exec(ctx, `INSERT INTO provider_calls
			(id, reservation_id, actor_user_id, kind)
			VALUES ($1,$2,$3,'llm')`, callID, sessionID, userID); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := s.pool.Exec(ctx, `UPDATE provider_calls
		SET opened_at=now()-interval '1 hour',
		    receipt_deadline_at=now()-interval '1 second'
		WHERE id=$1`, pastID); err != nil {
		t.Fatal(err)
	}
	abandoned, err := s.SweepExpiredProviderCalls(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if abandoned != 1 {
		t.Fatalf("abandoned calls=%d, want 1", abandoned)
	}
	var pastStatus, futureStatus string
	if err := s.pool.QueryRow(ctx, `SELECT status FROM provider_calls WHERE id=$1`, pastID).
		Scan(&pastStatus); err != nil {
		t.Fatal(err)
	}
	if err := s.pool.QueryRow(ctx, `SELECT status FROM provider_calls WHERE id=$1`, futureID).
		Scan(&futureStatus); err != nil {
		t.Fatal(err)
	}
	if pastStatus != "abandoned" || futureStatus != "open" {
		t.Fatalf("provider call states past=%q future=%q", pastStatus, futureStatus)
	}
}

func TestProviderReceiptCannotSettleAfterDeadlineBeforeSweep(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	sessionID, err := beginIngestSpend(ctx, s, userID, "")
	if err != nil {
		t.Fatal(err)
	}
	call := ProviderCallUsage{
		CallID: "pc_expired_direct", Kind: KindLLM, Purpose: "caption",
		Thinking: models.ThinkingInstant, Provider: "deepseek",
		Model: "deepseek-v4-flash", InputTokens: 10,
	}
	mustInsertProviderCall(t, s, sessionID, call)
	if _, err := s.pool.Exec(ctx, `UPDATE provider_calls
		SET opened_at=now()-interval '1 hour',
			receipt_deadline_at=now()-interval '1 second'
		WHERE id=$1`, call.CallID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SettleProviderCall(ctx, sessionID, call); !errors.Is(
		err, ErrProviderReceiptExpired,
	) {
		t.Fatalf("expired settlement error=%v, want receipt expired", err)
	}
	var status, errorCode string
	if err := s.pool.QueryRow(ctx, `SELECT status,COALESCE(error_code,'')
		FROM provider_calls WHERE id=$1`, call.CallID).Scan(&status, &errorCode); err != nil {
		t.Fatal(err)
	}
	if status != "abandoned" || errorCode != "receipt_timeout" {
		t.Fatalf("expired call status=%q code=%q", status, errorCode)
	}
	if n := eventCount(t, s, userID, sessionID); n != 0 {
		t.Fatalf("expired receipt ledger rows=%d, want 0", n)
	}
}

func TestStalePeriodDoesNotBlockTheNewMonth(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)

	limit := mustPlanLimits(t, s, PlanFree).CreditMicros
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits
		(user_id, period_start, used_micros)
		VALUES ($1, date_trunc('month', now())::date - interval '1 month', $2)`,
		userID, limit); err != nil {
		t.Fatal(err)
	}

	reported := mustBalance(t, s, userID)
	if reported.UsedMicros != 0 {
		t.Fatalf("CreditBalance used=%d, want 0 for a lapsed period", reported.UsedMicros)
	}

	id := mustBeginPlatformSession(t, ctx, s, userID)
	got := mustBalance(t, s, userID)
	if got.UsedMicros != 0 || got.ReservedMicros != 0 {
		t.Fatalf("after rollover begin: used=%d reserved=%d", got.UsedMicros, got.ReservedMicros)
	}
	if err := s.ReleaseCredits(ctx, id); err != nil {
		t.Fatal(err)
	}
}

func TestRecordUsageRollsStaleCounterBeforeIncrement(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	oldUsage := mustPlanLimits(t, s, PlanFree).CreditMicros
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits
		(user_id, period_start, used_micros)
		VALUES ($1, date_trunc('month', now())::date - interval '1 month', $2)`,
		userID, oldUsage); err != nil {
		t.Fatal(err)
	}

	const currentUsage = int64(2_500_000)
	if err := s.RecordUsage(ctx, UsageEvent{
		ActorUserID: userID, Kind: KindLLM, Surface: SurfaceChat,
		CreditMicros: currentUsage,
	}); err != nil {
		t.Fatal(err)
	}
	balance := mustBalance(t, s, userID)
	if balance.UsedMicros != currentUsage {
		t.Fatalf("used=%d, want only current-month %d", balance.UsedMicros, currentUsage)
	}
}

func TestRecordUsageIdempotencyKeyIsChargedOnce(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	event := UsageEvent{
		ActorUserID:    userID,
		Kind:           KindLLM,
		Surface:        SurfaceIngest,
		CreditMicros:   2_500_000,
		IdempotencyKey: uid("usage"),
	}
	if err := s.RecordUsage(ctx, event); err != nil {
		t.Fatal(err)
	}
	if err := s.RecordUsage(ctx, event); err != nil {
		t.Fatal(err)
	}
	balance := mustBalance(t, s, userID)
	if balance.UsedMicros != event.CreditMicros {
		t.Fatalf("used=%d, want one charge of %d", balance.UsedMicros, event.CreditMicros)
	}
	var events int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM usage_events
		WHERE idempotency_key=$1`, event.IdempotencyKey).Scan(&events); err != nil {
		t.Fatal(err)
	}
	if events != 1 {
		t.Fatalf("usage rows=%d, want 1", events)
	}
}

func TestGetBillingIncludesCreditCounters(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)

	info, err := s.GetBilling(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if info.CreditsLimitMicros != mustPlanLimits(t, s, PlanFree).CreditMicros {
		t.Fatalf("limit=%d, want free allowance", info.CreditsLimitMicros)
	}
	if info.CreditsUsedMicros != 0 || info.CreditsReservedMicros != 0 {
		t.Fatalf("fresh user used=%d reserved=%d", info.CreditsUsedMicros, info.CreditsReservedMicros)
	}
	if info.CreditsPeriodStart.IsZero() {
		t.Fatal("creditsPeriodStart should be set")
	}

	if err := s.RecordUsage(ctx, UsageEvent{
		ActorUserID:  userID,
		Kind:         KindLLM,
		Surface:      SurfaceChat,
		CreditMicros: 2_500_000,
	}); err != nil {
		t.Fatal(err)
	}
	info, err = s.GetBilling(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if info.CreditsUsedMicros != 2_500_000 {
		t.Fatalf("used=%d after record", info.CreditsUsedMicros)
	}
}

func TestUserUsageReportScopesToActorAndGroupsCurrentPeriod(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	other := newCreditsTestUser(t, s)

	if err := s.RecordUsage(ctx,
		UsageEvent{ActorUserID: userID, Kind: KindLLM, Surface: SurfaceChat, CatalogModel: models.Ref{ProviderSlug: "deepseek", ModelSlug: "deepseek-flash"}, CreditMicros: 1_000_000, InputTokens: 10, OutputTokens: 4},
		UsageEvent{ActorUserID: userID, Kind: KindEmbedding, Surface: SurfaceIngest, CreditMicros: 200_000},
		UsageEvent{ActorUserID: other, Kind: KindLLM, Surface: SurfaceChat, CreditMicros: 9_000_000},
	); err != nil {
		t.Fatal(err)
	}

	report, err := s.UserUsageReport(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	page, err := s.ListUsageEvents(ctx, userID, UsageEventParams{})
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 2 {
		t.Fatalf("events=%d, want 2 (other actor excluded)", len(page.Items))
	}
	var chat, ingest int64
	for _, b := range report.BySurface {
		switch b.Key {
		case SurfaceChat:
			chat = b.CreditMicros
		case SurfaceIngest:
			ingest = b.CreditMicros
		}
	}
	if chat != 1_000_000 || ingest != 200_000 {
		t.Fatalf("bySurface chat=%d ingest=%d", chat, ingest)
	}
	if page.Items[0].CreditMicros == 0 && page.Items[1].CreditMicros == 0 {
		t.Fatal("event rows should include credit micros, not USD")
	}
}

func TestIngestSpendCapsAndSettles(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)

	var ids []string
	for range ConcurrentIngestLeases {
		id, err := beginIngestSpend(ctx, s, userID, "")
		if err != nil {
			t.Fatal(err)
		}
		ids = append(ids, id)
	}
	if _, err := beginIngestSpend(ctx, s, userID, ""); !errors.Is(err, ErrTooManyIngestLeases) {
		t.Fatalf("21st ingest lease: %v", err)
	}
	slots, err := s.IngestSlots(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if slots.SlotsUsed != ConcurrentIngestLeases || slots.SlotsFree != 0 {
		t.Fatalf("slots %#v", slots)
	}

	chatID := mustBeginPlatformSession(t, ctx, s, userID)
	if err := s.ReleaseCredits(ctx, chatID); err != nil {
		t.Fatal(err)
	}

	if err := s.SettleCredits(ctx, ids[0]); err != nil {
		t.Fatal(err)
	}
	if err := s.ReleaseCredits(ctx, ids[1]); err != nil {
		t.Fatal(err)
	}
	slots, err = s.IngestSlots(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if slots.SlotsUsed != ConcurrentIngestLeases-2 || slots.SlotsFree != 2 {
		t.Fatalf("after close: %#v", slots)
	}
}

func TestIngestSpendRejectsWhenUsedAtLimit(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	limit := mustPlanLimits(t, s, PlanFree).CreditMicros
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits (user_id, used_micros, purchased_micros)
		VALUES ($1, $2, 0)`, userID, limit); err != nil {
		t.Fatal(err)
	}
	_, err := beginIngestSpend(ctx, s, userID, "")
	var exhausted *CreditsExhaustedError
	if !errors.As(err, &exhausted) {
		t.Fatalf("begin ingest at used limit: %v", err)
	}

	reservedID := newCreditsTestUser(t, s)
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_credits
		(user_id, used_micros, reserved_micros, purchased_micros) VALUES ($1, 0, $2, 0)`, reservedID, limit); err != nil {
		t.Fatal(err)
	}
	_, err = beginIngestSpend(ctx, s, reservedID, "")
	if !errors.As(err, &exhausted) {
		t.Fatalf("begin ingest at reserved limit: %v", err)
	}
}

func TestSweepReleasesOrphanIngestReservation(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	id, err := beginIngestSpend(ctx, s, userID, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE provider_sessions
		SET created_at = now() - interval '25 hours' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	released, err := s.SweepExpiredReservations(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if released < 1 {
		t.Fatalf("orphan ingest not swept: %d", released)
	}
	slots, err := s.IngestSlots(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if slots.SlotsUsed != 0 {
		t.Fatalf("orphan still counted: %#v", slots)
	}
}

func TestSweepKeepsReservationOwnedByPendingParseStage(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	userID := newCreditsTestUser(t, s)
	id, err := beginIngestSpend(ctx, s, userID, "")
	if err != nil {
		t.Fatal(err)
	}
	jobID := uid("job")
	if _, err := s.pool.Exec(ctx, `INSERT INTO jobs (id, type, payload)
		VALUES ($1, 'parse', jsonb_build_object('reservationId', $2::text))`, jobID, id); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = s.pool.Exec(context.Background(), `DELETE FROM jobs WHERE id=$1`, jobID)
	})
	if _, err := s.pool.Exec(ctx, `UPDATE provider_sessions
		SET created_at = now() - interval '25 hours' WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	if _, err := s.SweepExpiredReservations(ctx); err != nil {
		t.Fatal(err)
	}
	var status string
	if err := s.pool.QueryRow(ctx, `SELECT status FROM provider_sessions WHERE id=$1`, id).Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "open" {
		t.Fatalf("parse reservation status = %q, want open", status)
	}
}

func TestCreateSourceWithJobTakesIngestLease(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	reg, err := models.New(ctx, s.Pool())
	if err != nil {
		t.Fatal(err)
	}
	s.SetModelRegistry(reg)
	owner := newBlobTestUser(t, s, "u_ingest_lease")
	ws, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Ingest lease", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}

	f, _, err := s.createSourceWithJob(ctx, ws.ID, owner, "notes.md", "md",
		nil, "", 1, "sources/"+uid("blob"), "", "none")
	if err != nil {
		t.Fatal(err)
	}
	slots, err := s.IngestSlots(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	if slots.SlotsUsed != 1 || slots.SlotsFree != ConcurrentIngestLeases-1 {
		t.Fatalf("after ingest enqueue: %#v", slots)
	}

	var reservationID, processingRoute string
	if err := s.pool.QueryRow(ctx,
		`SELECT payload->>'reservationId', payload->'processingPlan'->>'route'
		 FROM jobs WHERE payload->>'fileId'=$1`,
		f.ID,
	).Scan(&reservationID, &processingRoute); err != nil {
		t.Fatal(err)
	}
	if reservationID == "" {
		t.Fatal("job payload missing reservationId")
	}
	if processingRoute != "raw_text" {
		t.Fatalf("processing route = %q, want raw_text", processingRoute)
	}
	var fileETag, payloadETag string
	if err := s.pool.QueryRow(ctx, `SELECT f.source_etag, j.payload->>'sourceETag'
		FROM files f JOIN jobs j ON j.payload->>'fileId'=f.id WHERE f.id=$1`, f.ID).
		Scan(&fileETag, &payloadETag); err != nil {
		t.Fatal(err)
	}
	if fileETag != "" || payloadETag != "" {
		t.Fatalf("legacy multipart ETag fence = file %q payload %q, want empty strings",
			fileETag, payloadETag)
	}

	if _, err := s.createReadyFile(ctx, ws.ID, owner, "clip.mp3", "audio",
		nil, "", 1, "sources/"+uid("blob")); err != nil {
		t.Fatal(err)
	}
	slots, err = s.IngestSlots(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	if slots.SlotsUsed != 1 {
		t.Fatalf("store-only file took an ingest slot: %#v", slots)
	}
}

func TestCreateSourceWithJobWithoutRegistryLeavesNoLease(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_ingest_noreg")
	ws, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "No registry", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = s.createSourceWithJob(ctx, ws.ID, owner, "notes.md", "md",
		nil, "", 1, "sources/"+uid("blob"), "", "none")
	if !errors.Is(err, ErrIngestUnpinnable) {
		t.Fatalf("err = %v, want ErrIngestUnpinnable", err)
	}
	slots, err := s.IngestSlots(ctx, owner)
	if err != nil {
		t.Fatal(err)
	}
	if slots.SlotsUsed != 0 {
		t.Fatalf("rolled-back enqueue left a lease: %#v", slots)
	}
}

func TestEstimateExceedsHeadroom(t *testing.T) {
	usage := CreditUsage{UsedMicros: 900, ReservedMicros: 100, LimitMicros: 1000}
	cases := []struct {
		estimate int64
		want     bool
	}{
		{0, false},                        // store-only or unknown: no estimate, no refusal
		{300, false},                      // lands exactly on the 30% headroom
		{301, true},                       // one past it
		{9_223_372_036_854_775_000, true}, // absurd: refused before overflow
	}
	for _, tc := range cases {
		if got := estimateExceedsHeadroom(usage, tc.estimate); got != tc.want {
			t.Errorf("estimate %d over headroom = %v, want %v", tc.estimate, got, tc.want)
		}
	}
}
