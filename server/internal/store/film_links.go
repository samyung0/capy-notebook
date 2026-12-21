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
