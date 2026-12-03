package main

import (
	"context"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/mail"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// mcpFeedbackDigestInterval is how often stored MCP feedback is emailed (Epo
// 2026-12-03).
const mcpFeedbackDigestInterval = 4 * time.Hour

// runMCPFeedbackDigestWorker emails SUPPORT_EMAIL the feedback outside agents
// sent through send_feedback since the last digest, at start and every 4
// hours; a run with none sends nothing.
func runMCPFeedbackDigestWorker(ctx context.Context, st *store.Store, sender mail.Sender, recipient string) {
	tick := func() {
		n, err := st.SendMCPFeedbackDigest(ctx, func(ctx context.Context, messages []store.MCPFeedback, more int) error {
			sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			_, err := sender.Send(sendCtx, mcpFeedbackDigest(recipient, messages, more))
			return err
		})
		if err != nil && ctx.Err() == nil {
			log.Printf("mcp feedback digest: %v", err)
		}
		if n > 0 {
			log.Printf("emailed %d mcp feedback message(s)", n)
		}
	}
	tick()
	ticker := time.NewTicker(mcpFeedbackDigestInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			tick()
		case <-ctx.Done():
			return
		}
	}
}

// mcpFeedbackDigest lists each message under who sent it, through which app
// (its name, official app and client id) and when.
func mcpFeedbackDigest(recipient string, messages []store.MCPFeedback, more int) mail.Message {
	subject := "Agent feedback"
	if len(messages) > 1 {
		subject = fmt.Sprintf("%d agent feedback messages", len(messages))
	}
	parts := make([]string, len(messages))
	for i, m := range messages {
		app := []string{}
		if m.ClientName != "" {
			app = append(app, m.ClientName)
		}
		if m.ClientApp != "" {
			app = append(app, "["+m.ClientApp+"]")
		}
		app = append(app, m.ClientID)
		parts[i] = fmt.Sprintf("From: %s <%s>\nApp: %s\nAt: %s\n\n%s", m.UserName, m.UserEmail,
			strings.Join(app, " "), m.CreatedAt.UTC().Format("2006-01-02 15:04 UTC"), m.Message)
	}
	text := strings.Join(parts, "\n\n----\n\n")
	if more > 0 {
		text += fmt.Sprintf("\n\n----\n\n%d more follow in the next digest.", more)
	}
	return mail.Message{To: recipient, Subject: subject, Text: text}
}
