package store

import (
	"context"
	"os"
	"testing"
	"time"
)

// openInternalPlanStore is a store whose database holds the Internal plan's
// limits, added as an operator adds them (deploy/internal-plan.sql).
func openInternalPlanStore(t *testing.T) *Store {
	t.Helper()
	body, err := os.ReadFile("../../../deploy/internal-plan.sql")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := openAccessTestStore(t).pool.Exec(context.Background(), string(body)); err != nil {
		t.Fatal(err)
	}
	// Limits load at startup, so the row takes a new store.
	return openAccessTestStore(t)
}

func setPlanOverride(t *testing.T, s *Store, userID string, plan *PlanTier) {
	t.Helper()
	if _, err := s.pool.Exec(context.Background(),
		`UPDATE users SET plan_override=$2 WHERE id=$1`, userID, plan); err != nil {
		t.Fatal(err)
	}
}

// Epo 2026-12-28: Internal raises storage and counts; credits and every
// per-upload limit are Pro's.
func TestInternalPlanLimits(t *testing.T) {
	s := openInternalPlanStore(t)
	want := mustPlanLimits(t, s, PlanPro)
	want.StorageBytes = 20_000_000_000
	want.OwnedWorkspaces = 500
	want.FilesPerWorkspace = 500
	want.TopicsPerWorkspace = 100
	want.ItemBanks = 500
	if got := mustPlanLimits(t, s, PlanInternal); got != want {
		t.Fatalf("internal limits=%+v, want %+v", got, want)
	}
}

// A granted plan applies on every read of the account's limits whatever its
// subscriptions did, survives Stripe's projection, and gives the account back
// its own state once taken away.
func TestInternalPlanWinsOverALapsedSubscription(t *testing.T) {
	s := openInternalPlanStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "internal_plan")
	ws, err := s.CreateWorkspace(ctx, user, WorkspaceCreate{Name: "Internal", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO user_storage (user_id, used_bytes) VALUES ($1,$2)
		ON CONFLICT (user_id) DO UPDATE SET used_bytes=$2`,
		user, mustPlanLimits(t, s, PlanFree).StorageBytes+1); err != nil {
		t.Fatal(err)
	}
	lapsed := proSubscription(user, uid("sub"), time.Now().Unix())
	lapsedAt := time.Now().AddDate(0, 0, -(overQuotaBufferDays + 1)).UTC()
	lapsed.Status, lapsed.CurrentPeriodEnd = "canceled", &lapsedAt
	if err := s.UpsertSubscription(ctx, lapsed); err != nil {
		t.Fatal(err)
	}
	state := func(want AccountState, plan PlanTier) {
		t.Helper()
		status, err := s.AccountAccess(ctx, user)
		if err != nil {
			t.Fatal(err)
		}
		if status.State != want || status.PlanTier != plan {
			t.Fatalf("account is %s on %s, want %s on %s", status.State, status.PlanTier, want, plan)
		}
	}
	state(AccountOverQuotaFrozen, PlanFree)

	internal := PlanInternal
	setPlanOverride(t, s, user, &internal)
	lapsed.StripeEventCreated++
	if err := s.UpsertSubscription(ctx, lapsed); err != nil {
		t.Fatal(err)
	}
	state(AccountActive, PlanInternal)
	if err := s.StorageFullErr(ctx, user); err != nil {
		t.Fatalf("storage: %v", err)
	}
	limits := mustPlanLimits(t, s, PlanInternal)
	if got, err := s.PayerPlanLimits(ctx, user); err != nil || got != limits {
		t.Fatalf("payer limits=%+v err=%v", got, err)
	}
	if got, err := s.GetWorkspace(ctx, user, ws.ID); err != nil || got.FilesLimit != limits.FilesPerWorkspace {
		t.Fatalf("workspace files limit=%d err=%v", got.FilesLimit, err)
	}
	if got, err := s.Me(ctx, user); err != nil || got.PlanTier != PlanInternal {
		t.Fatalf("me plan=%s err=%v", got.PlanTier, err)
	}
	billing, err := s.GetBilling(ctx, user)
	if err != nil {
		t.Fatal(err)
	}
	if billing.PlanTier != PlanInternal || billing.StorageLimitBytes != limits.StorageBytes ||
		billing.CreditsLimitMicros != mustPlanLimits(t, s, PlanPro).CreditMicros {
		t.Fatalf("billing=%+v", billing)
	}

	setPlanOverride(t, s, user, nil)
	state(AccountOverQuotaFrozen, PlanFree)
}
