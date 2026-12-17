package httpapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

func TestPublicWorkspaceSummary(t *testing.T) {
	h, _, blobs := openInternalHTTPWithBlob(t)
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, testdb.URL(t))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	owner, ws, topic, file := "u_summary_"+suffix, "ws_summary_"+suffix, "ch_summary_"+suffix, "f_summary_"+suffix
	exec := func(query string, args ...any) {
		t.Helper()
		if _, err := pool.Exec(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	exec(`INSERT INTO users (id,name,email,avatar_icon_id) VALUES ($1,'Summary author','summary@example.test','waves-01')`, owner)
	defer pool.Exec(ctx, `DELETE FROM users WHERE id=$1`, owner)
	exec(`INSERT INTO workspaces (id,user_id,name,description,privacy,icon_id) VALUES ($1,$2,'<script>title</script>','Only metadata','public','waves-03')`, ws, owner)
	exec(`INSERT INTO topics (id,workspace_id,name) VALUES ($1,$2,'Topic A')`, topic, ws)
	exec(`INSERT INTO files (id,workspace_id,user_id,name,kind,topic_id,position) VALUES ($1,$2,$3,'Source.pdf','pdf',$4,1)`, file, ws, owner, topic)
	// A member sees the owner's profile on the workspace card.
	exec(`INSERT INTO workspace_members (workspace_id,user_id,role) VALUES ($1,'u_viewer','viewer')`, ws)
	listed := doReq(t, h, http.MethodGet, "/api/workspaces?q=script%3Etitle", "u_viewer", nil)
	var cards []struct {
		Author    struct{ Name, AvatarURL string }
		FileCount int
	}
	if listed.Code != http.StatusOK || json.Unmarshal(listed.Body.Bytes(), &cards) != nil || len(cards) != 1 || cards[0].Author.Name != "Summary author" || cards[0].Author.AvatarURL != "/icons/waves-01.svg" || cards[0].FileCount != 1 {
		t.Fatalf("workspace card: %d %s", listed.Code, listed.Body.String())
	}
	exec(`INSERT INTO materials (id,created_by,owner_user_id,workspace_id,kind,title,hidden,topic_id,position)
  VALUES ('mat_a_'||$1,$1,$1,$2,'note','Lecture notes',false,$3,1),
  ('mat_b_'||$1,$1,$1,$2,'quiz','Hidden quiz',true,NULL,2),
  ('mat_c_'||$1,$1,$1,$2,'quiz','Cell practice',false,$3,3),
  ('mat_d_'||$1,$1,$1,$2,'diagram','Hidden diagram',true,$3,4),
  ('mat_e_'||$1,$1,$1,$2,'mindmap','Revision map',false,NULL,5)`, owner, ws, topic)
	key := "thumbs/" + file + "/capture.webp"
	if _, err := blobs.PutObjectOnce(ctx, key, strings.NewReader("preview"), "image/webp", ""); err != nil {
		t.Fatal(err)
	}
	exec(`UPDATE files SET thumbnail_key=$1 WHERE id=$2`, key, file)
	// The API takes the share token; the bare id never reaches it (Sam
	// 2026-10-18).
	if rec := doReq(t, h, http.MethodGet, "/api/public/workspaces/"+ws+"/summary", "", nil); rec.Code != 404 {
		t.Fatalf("bare id summary: %d", rec.Code)
	}
	path := "/api/public/workspaces/" + store.ShareToken(nil, ws) + "/summary"
	rec := doReq(t, h, http.MethodGet, path, "", nil)
	if rec.Code != 200 {
		t.Fatalf("summary: %d %s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal("summary must not cache")
	}
	var summary store.WorkspaceSummary
	if err := json.Unmarshal(rec.Body.Bytes(), &summary); err != nil {
		t.Fatal(err)
	}
	if summary.Name != "<script>title</script>" || summary.Description != "Only metadata" || summary.Author != "Summary author" || summary.Privacy != store.PrivacyPublic || len(summary.Topics) != 1 || len(summary.Topics[0].Files) != 2 || summary.Topics[0].Files[0].Name != "Source.pdf" || summary.Topics[0].Files[0].AddedAt.IsZero() || summary.Files == nil || summary.Tags == nil {
		t.Fatalf("summary = %#v", summary)
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &keys); err != nil {
		t.Fatal(err)
	}
	if summary.IconID != "waves-03" {
		t.Fatalf("summary icon = %q", summary.IconID)
	}
	if len(keys) != 10 || summary.AuthorAvatarURL != "/icons/waves-01.svg" {
		t.Fatalf("unexpected projection keys: %v", keys)
	}
	for _, secret := range []string{owner, ws, topic, file, "summary@example.test", "workspaceId", "content", "blob"} {
		if strings.Contains(rec.Body.String(), secret) {
			t.Fatalf("summary leaked %q", secret)
		}
	}
	if note := summary.Topics[0].Files[1]; note.MaterialKind != "note" || note.Name != "Lecture notes" || len(summary.Files) != 1 || summary.Files[0].MaterialKind != "mindmap" {
		t.Fatalf("public topic and unfiled rows: %v %v", summary.Topics, summary.Files)
	}
	if len(summary.Materials) != 1 || summary.Materials[0].Title != "Cell practice" {
		t.Fatalf("public materials: %v", summary.Materials)
	}
	ref := summary.Topics[0].Files[0].Thumbnail
	thumbPath := "/api/public/workspaces/" + store.ShareToken(nil, ws) + "/thumbnails/" + ref
	checkThumb := func(status int) {
		t.Helper()
		res := doReq(t, h, http.MethodGet, thumbPath, "", nil)
		if res.Code != status || (status == 200 && !strings.Contains(res.Body.String(), "image/webp")) {
			t.Fatalf("thumbnail %d %s", res.Code, res.Body.String())
		}
	}
	checkThumb(200)
	exec(`UPDATE files SET thumbnail_bytes=131073 WHERE id=$1`, file)
	checkThumb(404)
	exec(`UPDATE files SET thumbnail_bytes=7 WHERE id=$1`, file)
	exec(`UPDATE files SET hidden=true WHERE id=$1`, file)
	checkThumb(404)
	exec(`UPDATE files SET hidden=false,trashed_at=now(),trash_episode_id='test',purge_after=now()+interval '30 days' WHERE id=$1`, file)
	checkThumb(404)
	exec(`UPDATE files SET trashed_at=NULL,trash_episode_id=NULL,purge_after=NULL WHERE id=$1`, file)
	rec = doReq(t, h, http.MethodHead, path, "", nil)
	if rec.Code != 200 || rec.Body.Len() != 0 || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("HEAD %d %s", rec.Code, rec.Body.String())
	}
	exec(`UPDATE workspaces SET privacy='link',name='Renamed' WHERE id=$1`, ws)
	rec = doReq(t, h, http.MethodGet, path, "", nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"privacy":"link"`) || !strings.Contains(rec.Body.String(), "Renamed") {
		t.Fatalf("live summary %d %s", rec.Code, rec.Body.String())
	}
	exec(`INSERT INTO topics (id,workspace_id,name) SELECT $1 || n::text,$2,'Bounded topic' FROM generate_series(1,1000) n`, topic+"_extra_", ws)
	rec = doReq(t, h, http.MethodGet, path, "", nil)
	if rec.Code != 422 {
		t.Fatalf("oversized outline: %d %s", rec.Code, rec.Body.String())
	}
	exec(`UPDATE workspaces SET privacy='private' WHERE id=$1`, ws)
	checkThumb(404)
	for _, user := range []string{"", "u_owner"} {
		rec = doReq(t, h, http.MethodGet, path, user, nil)
		if rec.Code != 404 {
			t.Fatalf("private summary %d", rec.Code)
		}
	}
	exec(`DELETE FROM topics WHERE workspace_id=$1 AND id<>$2`, ws, topic)
	exec(`UPDATE workspaces SET privacy='public' WHERE id=$1`, ws)
	for _, state := range []string{"suspended", "pending", "deleted"} {
		switch state {
		case "suspended":
			exec(`UPDATE users SET suspended_at=now(),suspended_reason='test' WHERE id=$1`, owner)
		case "pending":
			exec(`UPDATE users SET suspended_at=NULL,suspended_reason=NULL,deletion_requested_at=now(),purge_after=now()+interval '1 day' WHERE id=$1`, owner)
		case "deleted":
			exec(`UPDATE users SET deleted_at=now() WHERE id=$1`, owner)
		}
		rec = doReq(t, h, http.MethodGet, path, "", nil)
		if rec.Code != 404 || rec.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s summary %d %s", state, rec.Code, rec.Body.String())
		}
	}
	for _, id := range []string{"invalid", "ws_missing", "ws_" + strings.Repeat("a", 65)} {
		rec = doReq(t, h, http.MethodGet, "/api/public/workspaces/"+store.ShareToken(nil, id)+"/summary", "", nil)
		if rec.Code != 404 {
			t.Fatalf("bad/missing ID %q: %d", id, rec.Code)
		}
	}
}

func TestWorkspaceDescriptionEditAndPrivateSummary(t *testing.T) {
	h := openShareHTTP(t)
	created := doReq(t, h, http.MethodPost, "/api/workspaces", "u_owner", map[string]any{"name": "Summary settings"})
	if created.Code != 201 {
		t.Fatal(created.Body.String())
	}
	var workspace store.Workspace
	if err := json.Unmarshal(created.Body.Bytes(), &workspace); err != nil {
		t.Fatal(err)
	}
	defer doReq(t, h, http.MethodDelete, "/api/workspaces/"+workspace.ID, "u_owner", nil)
	path := "/api/workspaces/" + workspace.ID
	for _, description := range []string{"New description", ""} {
		rec := doReq(t, h, http.MethodPatch, path, "u_owner", map[string]any{"description": description})
		if rec.Code != 200 {
			t.Fatal(rec.Body.String())
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &workspace); err != nil {
			t.Fatal(err)
		}
		if workspace.Description != description {
			t.Fatalf("description = %q", workspace.Description)
		}
	}
	rec := doReq(t, h, http.MethodPatch, path, "u_owner", map[string]any{"description": strings.Repeat("a", fieldlimits.WorkspaceDescription+1)})
	if rec.Code != 422 {
		t.Fatalf("description limit %d %s", rec.Code, rec.Body.String())
	}
	rec = doReq(t, h, http.MethodGet, "/api/public/workspaces/"+store.ShareToken(nil, workspace.ID)+"/summary", "u_owner", nil)
	if rec.Code != 404 {
		t.Fatalf("private owner summary %d", rec.Code)
	}
}
