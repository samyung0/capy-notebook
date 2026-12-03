package store

import (
	"context"
	"errors"
	"slices"
	"testing"
)

// Agent feedback (Epo 2026-12-03): at most MCPFeedbackWaiting of a user's
// messages wait; a digest emails the waiting ones oldest first with their
// sender and app and stamps them, so the next digest sends none again, and
// the user may send more; a user who asked to delete their account is held,
// and the purge deletes their feedback.
func TestMCPFeedbackDigest(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	user := newBlobTestUser(t, s, "u_mcp_feedback")
	leaving := newBlobTestUser(t, s, "u_mcp_feedback_leaving")
	client := "https://client.example.test/" + uid("feedback") + ".json"
	connect := func(user string) string {
		conn, _, err := s.AdmitMCPConnection(ctx, user, client, []string{"capy:read"})
		if err != nil {
			t.Fatal(err)
		}
		return conn
	}
	conn, leavingConn := connect(user), connect(leaving)
	name, app := "Claude", "claude"
	if err := s.SetMCPConnectionClient(ctx, user, client, &name, nil, &app); err != nil {
		t.Fatal(err)
	}
	var want []string
	for i := range MCPFeedbackWaiting {
		message := string(rune('a' + i))
		want = append(want, message)
		if err := s.AddMCPFeedback(ctx, user, conn, message); err != nil {
			t.Fatal(err)
		}
	}
	if err := s.AddMCPFeedback(ctx, user, conn, "one too many"); !errors.Is(err, ErrMCPFeedbackWaiting) {
		t.Fatalf("message past the waiting cap: %v", err)
	}
	if err := s.AddMCPFeedback(ctx, leaving, leavingConn, "held"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.RequestAccountDeletion(ctx, leaving, true); err != nil {
		t.Fatal(err)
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
	if !slices.Equal(texts, want) || sent[0].ClientName != "Claude" || sent[0].ClientApp != "claude" ||
		sent[0].UserEmail != user+"@example.test" {
		t.Fatalf("digest sent %+v", sent)
	}
	if again := digest(); len(again) != 0 {
		t.Fatalf("the next digest sent %+v", again)
	}
	if err := s.AddMCPFeedback(ctx, user, conn, "after the digest"); err != nil {
		t.Fatalf("a message once the waiting ones were emailed: %v", err)
	}

	if err := s.PurgeUser(ctx, leaving); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM mcp_feedback WHERE user_id=$1`, leaving).Scan(&n); err != nil || n != 0 {
		t.Fatalf("feedback after purge = %d %v", n, err)
	}
}
