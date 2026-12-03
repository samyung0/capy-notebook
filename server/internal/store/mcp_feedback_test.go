package store

import (
	"context"
	"slices"
	"testing"
)

// Agent feedback (Epo 2026-12-03): a digest emails the unsent messages oldest
// first with their sender and app, and stamps them, so the next digest sends
// none of them again; the account purge deletes a user's feedback.
func TestMCPFeedbackDigest(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_feedback")
	client := "https://client.example.test/" + uid("feedback") + ".json"
	conn, _, err := s.AdmitMCPConnection(ctx, user, client, []string{"capy:read"})
	if err != nil {
		t.Fatal(err)
	}
	name, app := "Claude", "claude"
	if err := s.SetMCPConnectionClient(ctx, user, client, &name, nil, &app); err != nil {
		t.Fatal(err)
	}
	for _, message := range []string{"first", "second"} {
		if err := s.AddMCPFeedback(ctx, user, conn, message); err != nil {
			t.Fatal(err)
		}
	}

	// The database is shared, so only this client's messages are checked.
	digest := func() []MCPFeedback {
		var mine []MCPFeedback
		if _, err := s.SendMCPFeedbackDigest(ctx, func(_ context.Context, messages []MCPFeedback, _ int) error {
			for _, m := range messages {
				if m.ClientID == client {
					mine = append(mine, m)
				}
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return mine
	}
	sent := digest()
	var texts []string
	for _, m := range sent {
		texts = append(texts, m.Message)
	}
	if !slices.Equal(texts, []string{"first", "second"}) || sent[0].ClientName != "Claude" ||
		sent[0].ClientApp != "claude" || sent[0].UserEmail != user+"@example.test" {
		t.Fatalf("digest sent %+v", sent)
	}
	if again := digest(); len(again) != 0 {
		t.Fatalf("the next digest sent %+v again", again)
	}

	if _, err := s.RequestAccountDeletion(ctx, user, true); err != nil {
		t.Fatal(err)
	}
	if err := s.PurgeUser(ctx, user); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM mcp_feedback WHERE user_id=$1`, user).Scan(&n); err != nil || n != 0 {
		t.Fatalf("feedback after purge = %d %v", n, err)
	}
}
