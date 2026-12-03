package store

import (
	"context"
	"errors"
	"time"
)

// MCP's send_feedback stores an outside agent's message to Capy's developers
// until the account is deleted, and a job at start and every 4 hours emails
// the unsent ones to SUPPORT_EMAIL (Epo 2026-12-03).

// MCPFeedbackWaiting is how many of a user's messages may wait for the
// digest (Epo 2026-12-03); send_feedback is refused past it.
const MCPFeedbackWaiting = 20

// MCPFeedbackPerDigest is the most messages one digest email holds, and
// mcpFeedbackDigestBytes the most message bytes past its first; the rest go
// in the next digest.
const (
	MCPFeedbackPerDigest   = 200
	mcpFeedbackDigestBytes = 1 << 20
)

// ErrMCPFeedbackWaiting refuses a message while MCPFeedbackWaiting of the
// user's wait for the digest.
var ErrMCPFeedbackWaiting = errors.New("mcp feedback: too many messages waiting")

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

// AddMCPFeedback stores a message for the next digest, or answers
// ErrMCPFeedbackWaiting when MCPFeedbackWaiting of the user's already wait.
// Two racing calls can each pass the count; the rate class bounds that.
func (s *Store) AddMCPFeedback(ctx context.Context, userID, connectionID, message string) error {
	tag, err := s.pool.Exec(ctx, `INSERT INTO mcp_feedback (id, user_id, connection_id, message)
		SELECT $1, $2, $3, $4
		WHERE (SELECT count(*) FROM mcp_feedback WHERE user_id=$2 AND emailed_at IS NULL) < $5`,
		uid("mfb"), userID, connectionID, message, MCPFeedbackWaiting)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrMCPFeedbackWaiting
	}
	return nil
}

// SendMCPFeedbackDigest calls send with the oldest unsent messages, at most
// MCPFeedbackPerDigest and mcpFeedbackDigestBytes of text, and the count left
// after them, and stamps the sent ones emailed when the send succeeds; a
// failed send leaves them for the next run. It sends nothing when no message
// waits.
//
// The rows stay locked until the commit and a concurrent run skips locked
// rows, so two API replicas never email one message twice; a message goes out
// again only if the commit fails after its email was sent. A message whose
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
	const from = `FROM mcp_feedback f JOIN users u ON u.id = f.user_id`
	const waiting = `WHERE f.emailed_at IS NULL AND u.deletion_requested_at IS NULL`
	rows, err := tx.Query(ctx, `SELECT f.id, f.message, u.name, COALESCE(u.email, ''), c.client_id,
			COALESCE(c.client_name, ''), COALESCE(c.client_app, ''), f.created_at
		`+from+` JOIN mcp_connections c ON c.id = f.connection_id
		`+waiting+`
		ORDER BY f.created_at, f.id
		LIMIT $1
		FOR UPDATE OF f SKIP LOCKED`, MCPFeedbackPerDigest)
	if err != nil {
		return 0, err
	}
	var ids []string
	var messages []MCPFeedback
	size := 0
	for rows.Next() {
		var id string
		var m MCPFeedback
		if err := rows.Scan(&id, &m.Message, &m.UserName, &m.UserEmail, &m.ClientID, &m.ClientName,
			&m.ClientApp, &m.CreatedAt); err != nil {
			rows.Close()
			return 0, err
		}
		if size += len(m.Message); len(messages) > 0 && size > mcpFeedbackDigestBytes {
			break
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
	var total int
	if err := tx.QueryRow(ctx, `SELECT count(*) `+from+` `+waiting).Scan(&total); err != nil {
		return 0, err
	}
	if err := send(ctx, messages, max(total-len(messages), 0)); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(ctx, `UPDATE mcp_feedback SET emailed_at = now() WHERE id = ANY($1)`, ids); err != nil {
		return 0, err
	}
	return len(messages), tx.Commit(ctx)
}
