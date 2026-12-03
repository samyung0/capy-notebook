package mcpserver

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

type sendFeedbackIn struct {
	Message string `json:"message"`
}

type sendFeedbackOut struct {
	Sent bool `json:"sent"`
}

// sendFeedback stores the agent's message to Capy's developers, emailed to
// SUPPORT_EMAIL in the next 4-hourly digest (Epo 2026-12-03). It leaves no
// activity row: it reads no workspace and changes nothing of the user's.
func (t *tools) sendFeedback(ctx context.Context, c *call, in sendFeedbackIn) (sendFeedbackOut, error) {
	message := strings.TrimSpace(in.Message)
	if message == "" || utf8.RuneCountInString(message) > store.MCPFeedbackMax {
		return sendFeedbackOut{}, refusal(fmt.Sprintf("message takes 1 to %d characters", store.MCPFeedbackMax))
	}
	if err := t.store.AddMCPFeedback(ctx, c.userID, c.connectionID, message); err != nil {
		return sendFeedbackOut{}, err
	}
	return sendFeedbackOut{Sent: true}, nil
}
