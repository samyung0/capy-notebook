package main

import (
	"context"
	"fmt"
	"log"
	"net/url"
	"strings"
	"time"
	"unicode"

	"github.com/samyung0/capy-notebook/server/internal/mail"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// mcpFeedbackDigestInterval is how often stored MCP feedback is emailed (Epo
// 2026-12-03).
const mcpFeedbackDigestInterval = 4 * time.Hour

// runMCPFeedbackDigestWorker emails SUPPORT_EMAIL the feedback outside agents
// sent through send_feedback since the last digest, at start and every 4
// hours; a run with none sends nothing. A failed send is reported, and its
// messages wait for the next run.
func runMCPFeedbackDigestWorker(ctx context.Context, st *store.Store, sender mail.Sender, recipient, appURL string) {
	host := appURL
	if u, err := url.Parse(appURL); err == nil && u.Host != "" {
		host = u.Host
	}
	tick := func() {
		n, err := st.SendMCPFeedbackDigest(ctx, func(ctx context.Context, messages []store.MCPFeedback, more int) error {
			sendCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
			defer cancel()
			_, err := sender.Send(sendCtx, mcpFeedbackDigest(recipient, host, messages, more))
			return err
		})
		if err != nil && ctx.Err() == nil {
			log.Printf("mcp feedback digest: %v", err)
			obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceMCP, "stage": "feedback_digest"})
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
// (its name, official app and client id) and when, with the environment's
// host in the subject. The message is quoted line by line, and control and
// bidi characters are dropped from it and the name, so its text cannot pass
// for another entry.
func mcpFeedbackDigest(recipient, host string, messages []store.MCPFeedback, more int) mail.Message {
	subject := fmt.Sprintf("[%s] Agent feedback", host)
	if len(messages) > 1 {
		subject = fmt.Sprintf("[%s] %d agent feedback messages", host, len(messages))
	}
	parts := make([]string, len(messages))
	for i, m := range messages {
		app := []string{}
		if m.ClientName != "" {
			app = append(app, oneLine(m.ClientName))
		}
		if m.ClientApp != "" {
			app = append(app, "["+m.ClientApp+"]")
		}
		app = append(app, m.ClientID)
		lines := strings.Split(plainText(m.Message), "\n")
		parts[i] = fmt.Sprintf("From: %s <%s>\nApp: %s\nAt: %s\n\n> %s", oneLine(m.UserName), m.UserEmail,
			strings.Join(app, " "), m.CreatedAt.UTC().Format("2006-01-02 15:04 UTC"), strings.Join(lines, "\n> "))
	}
	text := strings.Join(parts, "\n\n----\n\n")
	if more > 0 {
		text += fmt.Sprintf("\n\n----\n\n%d more follow in the next digest.", more)
	}
	return mail.Message{To: recipient, Subject: subject, Text: text}
}

// oneLine is plainText on one line, its whitespace runs one space.
func oneLine(s string) string {
	return strings.Join(strings.Fields(plainText(s)), " ")
}

// plainText drops control characters but newlines and tabs, and bidi
// controls.
func plainText(s string) string {
	return strings.Map(func(r rune) rune {
		if r != '\n' && r != '\t' && unicode.IsControl(r) || unicode.Is(unicode.Bidi_Control, r) {
			return -1
		}
		return r
	}, s)
}
