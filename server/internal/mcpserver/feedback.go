package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type sendFeedbackIn struct {
	Message string `json:"message"`
}

type sendFeedbackOut struct {
	Sent bool `json:"sent"`
}

// sendFeedback stores the agent's message to Capy's developers, emailed to
// SUPPORT_EMAIL in the next digest (Epo 2026-12-03), and logs a "Sent
// feedback" row in the app's Recent activity, outside any workspace.
func (t *tools) sendFeedback(ctx context.Context, c *call, in sendFeedbackIn) (sendFeedbackOut, error) {
	message := strings.TrimSpace(in.Message)
	if message == "" || utf8.RuneCountInString(message) > fieldlimits.MCPFeedback {
		return sendFeedbackOut{}, refusal(fmt.Sprintf("message takes 1 to %d characters", fieldlimits.MCPFeedback))
	}
	// Postgres text holds no NUL.
	if strings.ContainsRune(message, 0) {
		return sendFeedbackOut{}, refusal("message holds a NUL character")
	}
	err := t.store.AddMCPFeedback(ctx, c.userID, c.connectionID, message)
	if errors.Is(err, store.ErrMCPFeedbackWaiting) {
		return sendFeedbackOut{}, refusal(fmt.Sprintf("%d of this user's feedback messages are waiting to be "+
			"read; try again in a few hours", store.MCPFeedbackWaiting))
	}
	if err != nil {
		return sendFeedbackOut{}, err
	}
	c.wrote("send_feedback", "", store.MCPItem{})
	return sendFeedbackOut{Sent: true}, nil
}
