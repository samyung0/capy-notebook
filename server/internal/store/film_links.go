package store

import "context"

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
