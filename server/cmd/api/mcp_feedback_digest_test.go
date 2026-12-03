package main

import (
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// A feedback digest names each message's sender, app and time, and says how
// many wait for the next digest (Epo 2026-12-03).
func TestMCPFeedbackDigestNamesSenderAndApp(t *testing.T) {
	at := time.Date(2026, 12, 3, 5, 0, 0, 0, time.UTC)
	msg := mcpFeedbackDigest("support@example.test", []store.MCPFeedback{
		{Message: "list_files could filter by type.", UserName: "Kate", UserEmail: "kate@example.test",
			ClientID: "https://claude.ai/oauth/mcp-oauth-client-metadata", ClientName: "Claude", ClientApp: "claude", CreatedAt: at},
		{Message: "Thanks.", UserName: "Sam", UserEmail: "sam@example.test", ClientID: "dcr_1", CreatedAt: at},
	}, 3)
	if msg.To != "support@example.test" || msg.Subject != "2 agent feedback messages" {
		t.Fatalf("to %q, subject %q", msg.To, msg.Subject)
	}
	for _, want := range []string{
		"From: Kate <kate@example.test>\nApp: Claude [claude] https://claude.ai/oauth/mcp-oauth-client-metadata\nAt: 2026-12-03 05:00 UTC\n\nlist_files could filter by type.",
		"From: Sam <sam@example.test>\nApp: dcr_1\n",
		"3 more follow in the next digest.",
	} {
		if !strings.Contains(msg.Text, want) {
			t.Fatalf("text lacks %q:\n%s", want, msg.Text)
		}
	}
}
