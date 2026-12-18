package store

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

// The sitemap lists only public standalone pages and public workspaces of
// live owners (Epo 2026-12-17): never a private, link-only, hidden, trashed
// or filed item, nor a suspended owner's.
func TestSitemapListsOnlyPublicPages(t *testing.T) {
	f := newStudyFixture(t, "u_sitemap")
	ctx := context.Background()
	suspended := newBlobTestUser(t, f.s, "u_sitemap_suspended")
	quiz := func(owner string, privacy Privacy) string {
		t.Helper()
		q, err := f.s.CreateQuiz(ctx, Quiz{UserID: owner, Name: uid("Sitemap "), Questions: json.RawMessage(`[]`), Privacy: privacy})
		if err != nil {
			t.Fatal(err)
		}
		return q.ID
	}
	listed := quiz(f.user, PrivacyPublic)
	unlisted := map[string]string{
		"private":         quiz(f.user, PrivacyPrivate),
		"link":            quiz(f.user, PrivacyLink),
		"hidden":          quiz(f.user, PrivacyPublic),
		"trashed":         quiz(f.user, PrivacyPublic),
		"filed":           quiz(f.user, PrivacyPublic),
		"suspended owner": quiz(suspended, PrivacyPublic),
	}
	for _, sql := range []struct {
		query string
		args  []any
	}{
		{`UPDATE materials SET hidden=true WHERE id=$1`, []any{unlisted["hidden"]}},
		{`UPDATE materials SET trashed_at=now(), trash_episode_id='ep_sitemap', purge_after=now()+interval '30 days' WHERE id=$1`, []any{unlisted["trashed"]}},
		{`UPDATE materials SET workspace_id=$2 WHERE id=$1`, []any{unlisted["filed"], f.ws.ID}},
		{`UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, []any{suspended}},
		{`UPDATE workspaces SET privacy='public' WHERE id=$1`, []any{f.ws.ID}},
	} {
		if _, err := f.s.pool.Exec(ctx, sql.query, sql.args...); err != nil {
			t.Fatal(err)
		}
	}
	pages, err := f.s.SitemapPages(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var all []string
	for page := 1; page <= pages; page++ {
		paths, err := f.s.SitemapPaths(ctx, page)
		if err != nil {
			t.Fatal(err)
		}
		all = append(all, paths...)
	}
	listing := strings.Join(all, "\n")
	for _, id := range []string{listed, f.ws.ID} {
		if !strings.Contains(listing, id+".") {
			t.Errorf("%s is not listed", id)
		}
	}
	for why, id := range unlisted {
		if strings.Contains(listing, id+".") {
			t.Errorf("the %s quiz %s is listed", why, id)
		}
	}
}
