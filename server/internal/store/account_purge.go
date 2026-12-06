package store

import (
	"context"
	"strings"
	"time"
)

const sessionRevocationLease = 5 * time.Minute

// ClaimUsersDueForSessionRevocation leases due Clerk session sweeps. A soft
// lease makes the work replica-safe enough for an idempotent provider call and
// guarantees that a crashed worker becomes due again.
func (s *Store) ClaimUsersDueForSessionRevocation(
	ctx context.Context,
	limit int,
) ([]string, error) {
	if limit <= 0 {
		limit = 10
	}
	rows, err := s.pool.Query(ctx, `WITH due AS (
		SELECT id FROM users
		WHERE session_revoke_pending
		  AND deletion_requested_at IS NOT NULL
		  AND deleted_at IS NULL
		  AND COALESCE(session_revoke_not_before, now()) <= now()
		ORDER BY session_revoke_not_before NULLS FIRST, id
		FOR UPDATE SKIP LOCKED
		LIMIT $1
	)
	UPDATE users u SET
		session_revoke_not_before=now()+make_interval(secs => $2),
		updated_at=now()
	FROM due WHERE u.id=due.id
	RETURNING u.id`, limit, int(sessionRevocationLease/time.Second))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := make([]string, 0, limit)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (s *Store) MarkSessionRevocationComplete(ctx context.Context, userID string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE users SET
		session_revoke_pending=false,
		session_revoke_not_before=NULL,
		session_revoke_last_error='',
		updated_at=now()
		WHERE id=$1 AND session_revoke_pending`, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		var exists bool
		if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users WHERE id=$1)`, userID).
			Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return ErrNotFound
		}
	}
	return nil
}

func (s *Store) RetrySessionRevocation(
	ctx context.Context,
	userID string,
	revokeErr error,
) error {
	message := "session revocation failed"
	if revokeErr != nil && strings.TrimSpace(revokeErr.Error()) != "" {
		message = revokeErr.Error()
	}
	tag, err := s.pool.Exec(ctx, `UPDATE users SET
		session_revoke_pending=true,
		session_revoke_attempts=session_revoke_attempts+1,
		session_revoke_not_before=now()+make_interval(
			secs => LEAST(86400, 60 * (2 ^ LEAST(session_revoke_attempts, 10)))
		),
		session_revoke_last_error=$2,
		updated_at=now()
		WHERE id=$1 AND deletion_requested_at IS NOT NULL AND deleted_at IS NULL`, userID, message)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ClaimUsersDueForPurge returns tombstone candidates whose purge window has
// elapsed. The claim is soft: callers must call PurgeUser, which is idempotent
// against a concurrent purge of the same row.
func (s *Store) ClaimUsersDueForPurge(ctx context.Context, limit int) ([]string, error) {
	if limit <= 0 {
		limit = 10
	}
	rows, err := s.pool.Query(ctx, `SELECT id FROM users
		WHERE (deleted_at IS NULL
			AND purge_after IS NOT NULL
			AND purge_after <= now())
		   OR (deleted_at IS NOT NULL AND identity_delete_pending
			AND COALESCE(identity_delete_not_before, now()) <= now())
		ORDER BY COALESCE(identity_delete_not_before, purge_after)
		LIMIT $1`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// PurgeUser destroys the account's owned content, scrubs PII, and marks the row
// a tombstone. The user id is retained forever so authorship FKs stay valid
// and Stripe invoice history keeps its customer mapping.
//
// Owned content, PII scrubbing, and the tombstone are one transaction. Blob
// deletion remains an outbox side effect created by the same transaction.
func (s *Store) PurgeUser(ctx context.Context, userID string) error {
	conn, unlock, err := s.lockAccountLifecycle(ctx, userID)
	if err != nil {
		return err
	}
	defer unlock()

	var deletionRequestedAt, purgeAfter, deletedAt *time.Time
	err = conn.QueryRow(ctx, `SELECT deletion_requested_at, purge_after, deleted_at
		FROM users WHERE id=$1`, userID).Scan(&deletionRequestedAt, &purgeAfter, &deletedAt)
	if isNoRows(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if deletedAt != nil {
		return nil
	}
	if deletionRequestedAt == nil || purgeAfter == nil {
		return ErrForbidden
	}
	// Refuse a premature scrub that would destroy content while reactivation
	// is still offered. Immediate Clerk-deleted identities set purge_after=now.
	if purgeAfter.After(time.Now()) {
		return ErrForbidden
	}

	tx, err := conn.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)

	rows, err := tx.Query(ctx, `SELECT w.id FROM workspaces w
		WHERE w.user_id=$1
		ORDER BY w.id
		FOR UPDATE OF w`, userID)
	if err != nil {
		return err
	}
	owned := []string{}
	for rows.Next() {
		var workspaceID string
		if err := rows.Scan(&workspaceID); err != nil {
			rows.Close()
			return err
		}
		owned = append(owned, workspaceID)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	for _, workspaceID := range owned {
		// Purge already owns the account-lifecycle advisory lock and requires a
		// due deletion request above. The normal API gate would reject this
		// intentionally deletion-pending account and strand every purge.
		if _, err := s.deleteWorkspaceWithResultTx(
			ctx, tx, userID, workspaceID, false,
		); err != nil {
			return err
		}
	}

	// The account's job history names its files and workspaces, so it goes
	// with them, its standalone files' too (attempt rows cascade; billing rows
	// keep theirs with the attempt link cleared). Jobs it ran in other owners' workspaces stay with
	// those files, without its id (below).
	if _, err := tx.Exec(ctx, `DELETE FROM jobs WHERE payload->>'workspaceId' = ANY($1)
		OR (type IN ('import','parse','ingest','source_refresh')
			AND COALESCE(payload->>'workspaceId', '') = '' AND payload->>'actorUserId' = $2)`, owned, userID); err != nil {
		return err
	}

	// Everything else the account pays for goes with it, in other people's
	// workspaces too (uploader pays, Sam 2026-10-18): its standalone
	// materials, the files, materials and editor assets it uploaded or
	// created and its open reservations. The row triggers release blobs, jobs
	// and rooms as for any delete.
	for _, statement := range []string{
		`DELETE FROM materials WHERE owner_user_id=$1`,
		`DELETE FROM files WHERE user_id=$1`,
		`DELETE FROM editor_assets WHERE user_id=$1`,
		`DELETE FROM upload_sessions WHERE user_id=$1`,
	} {
		if _, err := tx.Exec(ctx, statement, userID); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM events WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM tasks WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM labels WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM conversations WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM tags WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM attempts WHERE user_id=$1`, userID); err != nil {
		return err
	}
	// Private marks on files in other people's workspaces outlive the files'
	// cascade, and the tombstone row never fires the author FK cascade.
	if _, err := tx.Exec(ctx, `DELETE FROM pdf_annotations WHERE author_id=$1`, userID); err != nil {
		return err
	}
	for _, table := range []string{"review_sessions", "study_progress", "review_states", "review_log", "answer_events", "question_answers", "bank_progress", "edit_incidents", "workspace_link_grants", "material_link_grants", "bank_comment_notices",
		// Open Checkout pages and the daily grading and invite counters
		// (Q315).
		"credit_checkouts", "grading_usage", "invite_usage",
		// The Yjs client ids assigned to it in documents it does not own
		// (Q226): the ids it wrote stay in those documents' state, so no one
		// takes them.
		"material_yjs_client_ids", "source_document_client_ids",
		// Make a quiz runs it started, in any workspace.
		"question_extractions",
		// Assignments given to it and its ticks; its attempts went above.
		"assignment_assignees", "assignment_done", "assignment_todo_checks", "assignment_todo_hidden", "assignment_grades",
		// Its item banks, with their questions, images and shares, and the
		// bank links it redeemed.
		"item_banks", "item_bank_link_grants",
		// The outside agents it let act as it (todo-mcp.md §3), and the
		// feedback they sent.
		"mcp_feedback", "mcp_connections"} {
		if _, err := tx.Exec(ctx, `DELETE FROM `+table+` WHERE user_id=$1`, userID); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM notifications WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM email_outbox WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM notification_prefs WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM lifecycle_notices WHERE user_id=$1`, userID); err != nil {
		return err
	}
	// Cloud-import identifiers can reveal document/drive identity and are not
	// needed once their actor requests destructive deletion. Completed upload
	// rows (workspace content) remain, but the provider-side request history does
	// not.
	if _, err := tx.Exec(ctx, `DELETE FROM source_import_jobs WHERE actor_user_id=$1`, userID); err != nil {
		return err
	}
	// The agent's receipts matter only in the actor's own chats, deleted
	// above; those without a conversation, in other owners' workspaces too,
	// go with them. Only the actor can Undo or read one (Epo 2026-10-24, Q355).
	if _, err := tx.Exec(ctx, `DELETE FROM agent_operations WHERE actor_user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE jobs SET payload=payload-'actorUserId'
		WHERE payload->>'actorUserId'=$1`, userID); err != nil {
		return err
	}
	// A refresh it requested of another owner's file keeps no id (Q315).
	if _, err := tx.Exec(ctx, `UPDATE jobs SET payload=payload-'requestedBy'
		WHERE payload->>'requestedBy'=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM user_model_reasoning WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM workspace_members WHERE user_id=$1`, userID); err != nil {
		return err
	}
	// A pending invite to this account stays listed for its owner, inert, until
	// its own expiry or Cancel: a row vanishing at the purge would tell the
	// owner the address had an account (human authorization, 2026-10-21).
	if _, err := tx.Exec(ctx, `UPDATE workspace_invites SET invited_user_id=NULL
		WHERE invited_user_id=$1 AND accepted_at IS NULL AND revoked_at IS NULL`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM workspace_invites
		WHERE invited_user_id=$1 OR invited_by=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE workspace_invites SET accepted_by=NULL
		WHERE accepted_by=$1`, userID); err != nil {
		return err
	}
	// Attribution in content owned by somebody else survives as a tombstone,
	// but no longer resolves to the deleted user's profile. Existing Plate
	// mentions keep their stored label; the collaborator directory drops them.
	for _, statement := range []string{
		`UPDATE files SET created_by=NULL WHERE created_by=$1`,
		`UPDATE files SET trashed_by=NULL WHERE trashed_by=$1`,
		`UPDATE materials SET trashed_by=NULL WHERE trashed_by=$1`,
		`UPDATE editor_assets SET created_by=NULL WHERE created_by=$1`,
		`UPDATE item_bank_questions SET created_by=NULL WHERE created_by=$1`,
		`UPDATE assignments SET created_by=NULL WHERE created_by=$1`,
		// The class keeps the paper and its members' work, charged to nobody
		// (the bill's trigger takes its billed rows off this account).
		`UPDATE assignments SET frozen_by=NULL, frozen_bytes=0 WHERE frozen_by=$1`,
		`UPDATE assignments SET bill_to=NULL WHERE bill_to=$1`,
		`UPDATE materials SET created_by=NULL WHERE created_by=$1`,
		`UPDATE materials SET updated_by=NULL WHERE updated_by=$1`,
		`UPDATE material_discussions SET created_by=NULL WHERE created_by=$1`,
		`UPDATE material_discussions SET deleted_by=NULL WHERE deleted_by=$1`,
		`UPDATE material_comments SET user_id=NULL WHERE user_id=$1`,
		`UPDATE material_comments SET deleted_by=NULL WHERE deleted_by=$1`,
	} {
		if _, err := tx.Exec(ctx, statement, userID); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `DELETE FROM operators WHERE user_id=$1`, userID); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE reconcile_runs SET requested_by_name=''
		WHERE requested_by_id=$1`, userID); err != nil {
		return err
	}
	// Webhook payloads can contain the old name, email, and avatar. Keep event
	// identity/status for delivery diagnostics but remove the personal body.
	if _, err := tx.Exec(ctx, `UPDATE webhook_events SET payload='{}'::jsonb
		WHERE user_id=$1`, userID); err != nil {
		return err
	}

	// Scrub PII. Keep stripe_customer_id — invoice history depends on it.
	// email is set NULL so the unique active-email index frees the address.
	tag, err := tx.Exec(ctx, `UPDATE users SET
			name = '',
			email = NULL,
			avatar_url = NULL, avatar_icon_id = NULL,
			class_label = NULL,
			streak = 0,
			suspended_at = NULL,
			suspended_reason = NULL,
			deleted_at = COALESCE(deleted_at, now()),
			deletion_requested_at = COALESCE(deletion_requested_at, now()),
				purge_after = COALESCE(purge_after, now()),
				identity_delete_pending = identity_deleted_at IS NULL,
				identity_delete_not_before = CASE
					WHEN identity_deleted_at IS NULL THEN now()
					ELSE identity_delete_not_before END,
				updated_at = now()
		WHERE id = $1 AND deleted_at IS NULL`, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		// Concurrent purge won; treat as success.
		return tx.Commit(ctx)
	}
	return tx.Commit(ctx)
}

func (s *Store) MarkIdentityDeletionComplete(ctx context.Context, userID string) error {
	return markIdentityDeletionComplete(ctx, s.pool, userID)
}

func markIdentityDeletionComplete(ctx context.Context, db lifecycleDB, userID string) error {
	tag, err := db.Exec(ctx, `UPDATE users SET
		identity_deleted_at=COALESCE(identity_deleted_at, now()),
		identity_delete_pending=false, identity_delete_not_before=NULL,
		session_revoke_pending=false, session_revoke_not_before=NULL,
		session_revoke_last_error='',
		updated_at=now() WHERE id=$1`, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

func (s *Store) RetryIdentityDeletion(ctx context.Context, userID string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE users SET
		identity_delete_pending=true,
		identity_delete_attempts=identity_delete_attempts+1,
		identity_delete_not_before=now()+make_interval(
			secs => LEAST(86400, 60 * (2 ^ LEAST(identity_delete_attempts, 10)))
		), updated_at=now()
		WHERE id=$1 AND deleted_at IS NOT NULL AND identity_deleted_at IS NULL`, userID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}
