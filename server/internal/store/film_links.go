package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// CanLinkFilms checks a set of distinct IDs for an already authorized
// material write. A workspace editor can use its films, including hidden
// files. A personal item can only take the caller's personal films.
func (s *Store) CanLinkFilms(ctx context.Context, user, workspace string, ids []string) (bool, error) {
	var n int
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM files f WHERE f.id=ANY($1)
 AND f.kind='film' AND f.status='ready' AND f.trashed_at IS NULL AND f.submission_position IS NULL AND f.bank_question_id IS NULL
 AND COALESCE(f.blob_path,'')<>''
 AND (f.workspace_id=NULLIF($2,'') OR ($2='' AND f.workspace_id IS NULL AND f.user_id=$3))`, ids, workspace, user).Scan(&n)
	return n == len(ids), err
}

// SlideFilmFile is the film a slide's link linkID plays in deck deckID, whose
// read the caller checked, canEdit when they edit its workspace (Epo
// 2026-12-22, "Resolve through the copy", then the review's fixes):
//   - linkID when that file sits live in the deck's place (its workspace, or
//     for a deck in no workspace its owner's files there);
//   - else a ready, live film there copied from it (files.copied_from), one
//     hidden from members only for an editor: the copy fewest clones from it
//     first (Epo 2026-12-22, "Direct copy across chains"), newest among
//     equals;
//   - else linkID, whose own read then decides.
//
// The deck's bytes keep the original's id.
func (s *Store) SlideFilmFile(ctx context.Context, deckID, linkID string, canEdit bool) (string, error) {
	var workspaceID, ownerID string
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id,''), user_id FROM files WHERE id=$1`, deckID).
		Scan(&workspaceID, &ownerID)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	place, at := `f.workspace_id=$1`, workspaceID
	if workspaceID == "" {
		place, at = `f.workspace_id IS NULL AND f.user_id=$1 AND f.bank_question_id IS NULL`, ownerID
	}
	var fileID string
	err = s.pool.QueryRow(ctx, `SELECT COALESCE(
		(SELECT f.id FROM files f WHERE f.id=$2 AND f.trashed_at IS NULL AND `+place+`),
		(SELECT f.id FROM files f WHERE `+place+` AND $2=ANY(f.copied_from)
			AND f.kind='film' AND f.status='ready' AND f.trashed_at IS NULL AND (NOT f.hidden OR $3)
			ORDER BY cardinality(f.copied_from) - array_position(f.copied_from, $2), f.added_at DESC, f.id DESC LIMIT 1),
		$2)`, at, linkID, canEdit).Scan(&fileID)
	return fileID, err
}

// GradedQuizzesShowing lists the published graded quizzes of the films' own
// workspaces that show one of them, in the order posted, for the app to name
// before it trashes or moves one (Epo 2026-12-23, "Warn before deleting"). The
// caller is told of the films they may trash: a workspace's, as its owner or
// editor, and their own, whose quizzes come without a title when they do not
// edit there.
func (s *Store) GradedQuizzesShowing(ctx context.Context, userID string, fileIDs []string) ([]MCPAssignmentRef, error) {
	rows, err := s.pool.Query(ctx, `SELECT a.id, CASE WHEN edits.here THEN a.title ELSE '' END
		FROM files f
		JOIN workspaces w ON w.id=f.workspace_id
		JOIN assignments a ON a.workspace_id=w.id AND NOT a.draft AND position(f.id IN a.questions::text) > 0
		CROSS JOIN LATERAL (SELECT w.user_id=$1 OR EXISTS (SELECT 1 FROM workspace_members m
			WHERE m.workspace_id=w.id AND m.user_id=$1 AND m.role IN ('owner','editor')) AS here) edits
		WHERE f.id=ANY($2) AND f.kind='film' AND (edits.here OR f.user_id=$1)
		GROUP BY a.id, a.title, a.posted_at, edits.here ORDER BY a.posted_at, a.id`, userID, fileIDs)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (MCPAssignmentRef, error) {
		var ref MCPAssignmentRef
		return ref, row.Scan(&ref.ID, &ref.Title)
	})
}
