package store

import (
	"context"
	"time"
)

// MCP's send_feedback stores an outside agent's message to Capy's developers
// until the account is deleted, and a job every 4 hours emails the unsent
// ones to SUPPORT_EMAIL (Epo 2026-12-03).

// MCPFeedbackMax is the longest message send_feedback takes, in characters.
const MCPFeedbackMax = 5000

// MCPFeedbackDigest is the most messages one digest email holds; the rest go
// out in the next one.
const MCPFeedbackDigest = 200

// MCPFeedback is one message as its digest email shows it: who sent it,
// through which app, and when.
type MCPFeedback struct {
	Message    string
	UserName   string
	UserEmail  string
	ClientID   string
	ClientName string
	ClientApp  string
	CreatedAt  time.Time
}

// AddMCPFeedback stores a message for the next digest.
func (s *Store) AddMCPFeedback(ctx context.Context, userID, connectionID, message string) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO mcp_feedback (id, user_id, connection_id, message)
		VALUES ($1, $2, $3, $4)`, uid("mfb"), userID, connectionID, message)
	return err
}

// SendMCPFeedbackDigest calls send with the oldest MCPFeedbackDigest unsent
// messages and the count left after them, and stamps those messages emailed
// when the send succeeds; a failed send leaves them for the next run. It
// sends nothing when no message waits.
//
// The rows stay locked until the commit and a concurrent run skips locked
// rows, so two API replicas never email one message twice. A message whose
// author has requested account deletion is held, and the purge deletes it.
func (s *Store) SendMCPFeedbackDigest(
	ctx context.Context,
	send func(ctx context.Context, messages []MCPFeedback, more int) error,
) (int, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `SELECT f.id, f.message, u.name, COALESCE(u.email, ''), c.client_id,
			COALESCE(c.client_name, ''), COALESCE(c.client_app, ''), f.created_at
		FROM mcp_feedback f
		JOIN users u ON u.id = f.user_id
		JOIN mcp_connections c ON c.id = f.connection_id
		WHERE f.emailed_at IS NULL AND u.deletion_requested_at IS NULL
		ORDER BY f.created_at, f.id
		FOR UPDATE OF f SKIP LOCKED`)
	if err != nil {
		return 0, err
	}
	var ids []string
	var messages []MCPFeedback
	for rows.Next() {
		var id string
		var m MCPFeedback
		if err := rows.Scan(&id, &m.Message, &m.UserName, &m.UserEmail, &m.ClientID, &m.ClientName,
			&m.ClientApp, &m.CreatedAt); err != nil {
			rows.Close()
			return 0, err
		}
		ids = append(ids, id)
		messages = append(messages, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}
	if len(messages) == 0 {
		return 0, nil
	}
	listed := min(len(messages), MCPFeedbackDigest)
	if err := send(ctx, messages[:listed], len(messages)-listed); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `UPDATE mcp_feedback SET emailed_at = now() WHERE id = ANY($1)`,
		ids[:listed]); err != nil {
		return 0, err
	}
	return listed, tx.Commit(ctx)
}
