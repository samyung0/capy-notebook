package store

import "context"

// CanLinkFilms checks a set of distinct IDs for an already authorized
// material write. A workspace editor can use its films, including hidden
// files. A personal item can only take the caller's personal films.
func (s *Store) CanLinkFilms(ctx context.Context, user, workspace string, ids []string) (bool, error) {
	var n int
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM files f WHERE f.id=ANY($1)
 AND f.kind='film' AND f.status='ready' AND f.trashed_at IS NULL AND f.submission_position IS NULL
 AND COALESCE(f.blob_path,'')<>''
 AND (f.workspace_id=NULLIF($2,'') OR ($2='' AND f.workspace_id IS NULL AND f.user_id=$3))`, ids, workspace, user).Scan(&n)
	return n == len(ids), err
}

// SlideFilmFile is the film a slide's link linkID plays in deck deckID, whose
// read the caller checked (Epo 2026-12-22, "Resolve through the copy"):
// linkID when that file sits in the deck's place (its workspace, or for a deck
// in no workspace its owner's files there), else the newest ready, untrashed
// film there copied from it (files.copied_from), else linkID, whose own read
// then decides. The deck's bytes keep the original's id.
func (s *Store) SlideFilmFile(ctx context.Context, deckID, linkID string) (string, error) {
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
		place, at = `f.workspace_id IS NULL AND f.user_id=$1`, ownerID
	}
	var fileID string
	err = s.pool.QueryRow(ctx, `SELECT COALESCE(
		(SELECT f.id FROM files f WHERE f.id=$2 AND `+place+`),
		(SELECT f.id FROM files f WHERE `+place+` AND $2=ANY(f.copied_from)
			AND f.kind='film' AND f.status='ready' AND f.trashed_at IS NULL
			ORDER BY f.added_at DESC, f.id DESC LIMIT 1),
		$2)`, at, linkID).Scan(&fileID)
	return fileID, err
}
