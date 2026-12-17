package store

import "context"

// Only standalone pages with anonymous reads belong here. Explore also
// lists banks and workspace children, which require sign-in.
const sitemapRows = `
 SELECT w.id, 'workspace' AS kind FROM workspaces w JOIN users owner ON owner.id=w.user_id
 WHERE w.privacy='public' AND ` + exploreOwnerLive + `
 UNION ALL
 SELECT m.id, m.kind FROM materials m JOIN users owner ON owner.id=m.owner_user_id
 WHERE m.privacy='public' AND m.workspace_id IS NULL AND m.parent_material_id IS NULL
 AND m.kind IN ('note','quiz','flashcards') AND m.trashed_at IS NULL
 AND m.assignment_id IS NULL AND NOT m.hidden AND ` + exploreOwnerLive

const sitemapSize = 10000

func (s *Store) SitemapPages(ctx context.Context) (int, error) {
	var count int
	err := s.pool.QueryRow(ctx, "SELECT count(*) FROM ("+sitemapRows+") AS pages").Scan(&count)
	return (count + sitemapSize - 1) / sitemapSize, err
}

func (s *Store) SitemapPaths(ctx context.Context, page int) ([]string, error) {
	rows, err := s.pool.Query(ctx, sitemapRows+" ORDER BY id LIMIT $1 OFFSET $2", sitemapSize, (page-1)*sitemapSize)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var paths []string
	for rows.Next() {
		var id, kind string
		if err := rows.Scan(&id, &kind); err != nil {
			return nil, err
		}
		if kind == "workspace" {
			paths = append(paths, SharePath(s.shareLinkSecret, id))
		} else {
			paths = append(paths, materialSharePath(s.shareLinkSecret, kind, id, "", ""))
		}
	}
	return paths, rows.Err()
}
