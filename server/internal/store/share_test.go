package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

type pausingCloneStarter struct {
	starter cloneTxStarter
	reached chan struct{}
	proceed chan struct{}
	pauseOn string
}

func (s pausingCloneStarter) BeginTx(ctx context.Context, options pgx.TxOptions) (pgx.Tx, error) {
	tx, err := s.starter.BeginTx(ctx, options)
	if err != nil {
		return nil, err
	}
	return &pausingCloneTx{
		Tx: tx, reached: s.reached, proceed: s.proceed, pauseOn: s.pauseOn,
	}, nil
}

type pausingCloneTx struct {
	pgx.Tx
	reached chan struct{}
	proceed chan struct{}
	pauseOn string
	once    sync.Once
}

func (tx *pausingCloneTx) Query(
	ctx context.Context,
	sql string,
	args ...any,
) (pgx.Rows, error) {
	pauseOn := tx.pauseOn
	if pauseOn == "" {
		pauseOn = "FROM users WHERE id=ANY"
	}
	if strings.Contains(sql, pauseOn) {
		tx.once.Do(func() {
			close(tx.reached)
			select {
			case <-tx.proceed:
			case <-ctx.Done():
			}
		})
	}
	return tx.Tx.Query(ctx, sql, args...)
}

func TestWorkspaceCloneRejectsAPathReapedAfterItsSnapshot(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_clone_blob_fence_source")
	targetID := newBlobTestUser(t, s, "u_clone_blob_fence_target")
	source, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Blob fence", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, source.ID); err != nil {
		t.Fatal(err)
	}
	path := "sources/" + uid("clone-fence")
	file, err := s.createReadyFile(
		ctx, source.ID, ownerID, "source.pdf", "pdf", nil, "", 128, path,
	)
	if err != nil {
		t.Fatal(err)
	}

	reached := make(chan struct{})
	proceed := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		_, _, _, cloneErr := s.cloneWorkspaceOnce(ctx, pausingCloneStarter{
			starter: s.pool, reached: reached, proceed: proceed,
			pauseOn: "FROM blobs",
		}, targetID, source.ID, WorkspaceCreate{Name: "Clone"})
		result <- cloneErr
	}()
	<-reached
	if _, err := s.pool.Exec(ctx, `DELETE FROM files WHERE id=$1`, file.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE pending_blob_deletions
		SET not_before='-infinity' WHERE object_path=$1`, path); err != nil {
		t.Fatal(err)
	}
	claims, err := s.ClaimBlobDeletions(ctx, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(claims) != 1 || claims[0].ObjectPath != path {
		t.Fatalf("blob claims = %#v, want %q", claims, path)
	}
	if err := s.FinishBlobDeletions(ctx, claims); err != nil {
		t.Fatal(err)
	}
	close(proceed)
	if err := <-result; !isRetryableTransactionError(err) {
		t.Fatalf("clone error = %v, want retryable path teardown race", err)
	}
	if got := blobRefCount(t, s, path); got != 0 {
		t.Fatalf("deleted path refcount = %d, want 0", got)
	}
}

// A clone transaction that keeps failing on serialization runs three times in
// all, then tells the user the source changed (409 clone_source_changed), so
// they can clone again.
func TestCloneStopsAfterThreeSerializationFailures(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, code := range []string{"40001", "40P01"} {
		calls := 0
		err := retryClone(ctx, func() error {
			calls++
			return &pgconn.PgError{Code: code}
		})
		if calls != 3 || !errors.Is(err, ErrCloneSourceChanged) {
			t.Fatalf("%s: %d transactions, error %v; want 3 and ErrCloneSourceChanged", code, calls, err)
		}
	}
}

func assertAccountRowRemainsUnlocked(
	t *testing.T,
	s *Store,
	ctx context.Context,
	userID string,
) {
	t.Helper()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background())
	if _, err := tx.Exec(ctx,
		`SELECT id FROM users WHERE id=$1 FOR UPDATE NOWAIT`, userID,
	); err != nil {
		t.Fatalf("delete locked account before clone fence: %v", err)
	}
}

func TestMaterialDeleteTakesCloneFenceBeforeAccountLock(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_material_delete_lock_order")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Material hierarchy", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, Kind: "note", Title: "Delete lock order",
		Content: content, WorkspaceID: workspace.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, unlock, err := s.lockWorkspaceCloneSource(ctx, workspace.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	locked := true
	defer func() {
		if locked {
			unlock()
		}
	}()

	started := make(chan struct{})
	deleted := make(chan error, 1)
	go func() {
		close(started)
		deleted <- trashAndPurgeMaterial(ctx, s, ownerID, source.ID)
	}()
	<-started
	time.Sleep(100 * time.Millisecond)
	assertAccountRowRemainsUnlocked(t, s, ctx, ownerID)

	unlock()
	locked = false
	if err := <-deleted; err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceDeleteTakesCloneFenceBeforeAccountLock(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_workspace_delete_lock_order")
	source, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Delete lock order", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	material, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, Kind: "note", Title: "Contained clone fence",
		Content: content, WorkspaceID: source.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, unlock, err := s.lockMaterialCloneSource(ctx, material.ID, false)
	if err != nil {
		t.Fatal(err)
	}
	locked := true
	defer func() {
		if locked {
			unlock()
		}
	}()

	started := make(chan struct{})
	deleted := make(chan error, 1)
	go func() {
		close(started)
		deleted <- s.DeleteWorkspace(ctx, ownerID, source.ID)
	}()
	<-started
	time.Sleep(100 * time.Millisecond)
	assertAccountRowRemainsUnlocked(t, s, ctx, ownerID)

	unlock()
	locked = false
	if err := <-deleted; err != nil {
		t.Fatal(err)
	}
}

func TestUninitializedContentCommandBootstrapsThroughCollaboration(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	current, err := materialdoc.QuizDocument(json.RawMessage(`[{"id":"q1","stem":[],"parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"Before"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	desired := strings.Replace(current, "Before", "After", 1)
	material, err := s.CreateMaterial(ctx, Material{
		CreatedBy: "u_owner", Kind: "quiz", Title: "Quiz", Content: current,
	})
	if err != nil {
		t.Fatal(err)
	}
	seen := make(chan struct{}, 1)
	sidecar := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/commands" || r.Header.Get("X-Collaboration-Secret") != "command-secret" {
			http.Error(w, "bad command", http.StatusBadRequest)
			return
		}
		seen <- struct{}{}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"applied"}`))
	}))
	t.Cleanup(sidecar.Close)
	s.ConfigureCollaboration(sidecar.URL, "command-secret")

	handled, err := s.applyAuthoritativeContentCommand(
		ctx, material.ID, "u_owner", current, desired, nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	if !handled {
		t.Fatal("uninitialized material fell back to SQL instead of bootstrapping through collaboration")
	}
	select {
	case <-seen:
	default:
		t.Fatal("collaboration command was not sent")
	}
}

func TestConcurrentMaterialClonesBothComplete(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_clone_lock_source")
	targets := []string{
		newBlobTestUser(t, s, "u_clone_lock_target_1"),
		newBlobTestUser(t, s, "u_clone_lock_target_2"),
		newBlobTestUser(t, s, "u_clone_lock_target_3"),
		newBlobTestUser(t, s, "u_clone_lock_target_4"),
	}
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, Kind: "note", Title: "Concurrent clone",
		Content: content, Privacy: PrivacyPublic,
	})
	if err != nil {
		t.Fatal(err)
	}
	errs := make(chan error, len(targets))
	for _, targetID := range targets {
		go func() {
			_, _, cloneErr := s.CloneMaterial(ctx, targetID, source.ID, CloneTarget{Name: "Clone"})
			errs <- cloneErr
		}()
	}
	for range targets {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent material clone: %v", err)
		}
	}
}

func TestMaterialCloneDoesNotWaitForSourceRow(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_clone_unlocked_material_source")
	targetID := newBlobTestUser(t, s, "u_clone_unlocked_material_target")
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, Kind: "note", Title: "Unlocked clone",
		Content: content, Privacy: PrivacyPublic,
	})
	if err != nil {
		t.Fatal(err)
	}
	blocker, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback(context.Background())
	if _, err := blocker.Exec(ctx, `SELECT id FROM materials WHERE id=$1 FOR UPDATE`, source.ID); err != nil {
		t.Fatal(err)
	}

	cloneCtx, cloneCancel := context.WithTimeout(ctx, 2*time.Second)
	defer cloneCancel()
	if _, _, err := s.CloneMaterial(cloneCtx, targetID, source.ID, CloneTarget{Name: "Clone"}); err != nil {
		t.Fatalf("clone waited for source material row: %v", err)
	}
}

func TestCloneSourceWaitersDoNotExhaustPool(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_clone_pool_source")
	targetID := newBlobTestUser(t, s, "u_clone_pool_target")
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, Kind: "note", Title: "Clone pool",
		Content: content, Privacy: PrivacyPublic,
	})
	if err != nil {
		t.Fatal(err)
	}

	blocker, err := s.pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	locked := true
	defer func() {
		if locked {
			_, _ = blocker.Exec(context.Background(),
				`SELECT pg_advisory_unlock(hashtextextended($1, 0))`,
				"clone-source:material:"+source.ID)
		}
		blocker.Release()
	}()
	if _, err := blocker.Exec(ctx,
		`SELECT pg_advisory_lock(hashtextextended($1, 0))`,
		"clone-source:material:"+source.ID); err != nil {
		t.Fatal(err)
	}

	waiterCount := int(s.pool.Config().MaxConns) * 2
	errs := make(chan error, waiterCount)
	for range waiterCount {
		go func() {
			_, _, cloneErr := s.CloneMaterial(ctx, targetID, source.ID, CloneTarget{Name: "Clone"})
			errs <- cloneErr
		}()
	}
	time.Sleep(100 * time.Millisecond)
	queryCtx, queryCancel := context.WithTimeout(ctx, 2*time.Second)
	defer queryCancel()
	var one int
	if err := s.pool.QueryRow(queryCtx, `SELECT 1`).Scan(&one); err != nil {
		t.Fatalf("clone waiters exhausted connection pool: %v", err)
	}
	if one != 1 {
		t.Fatalf("unrelated query returned %d", one)
	}

	if _, err := blocker.Exec(ctx,
		`SELECT pg_advisory_unlock(hashtextextended($1, 0))`,
		"clone-source:material:"+source.ID); err != nil {
		t.Fatal(err)
	}
	locked = false
	for range waiterCount {
		if err := <-errs; err != nil {
			t.Fatalf("waiting clone: %v", err)
		}
	}
}

func TestConcurrentWorkspaceClonesBothComplete(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_workspace_clone_lock_source")
	targets := []string{
		newBlobTestUser(t, s, "u_workspace_clone_lock_target_1"),
		newBlobTestUser(t, s, "u_workspace_clone_lock_target_2"),
		newBlobTestUser(t, s, "u_workspace_clone_lock_target_3"),
		newBlobTestUser(t, s, "u_workspace_clone_lock_target_4"),
	}
	source, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Concurrent workspace clone", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, source.ID); err != nil {
		t.Fatal(err)
	}
	errs := make(chan error, len(targets))
	for _, targetID := range targets {
		go func() {
			_, cloneErr := s.CloneWorkspace(ctx, targetID, source.ID, WorkspaceCreate{Name: "Clone"})
			errs <- cloneErr
		}()
	}
	for range targets {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent workspace clone: %v", err)
		}
	}
}

func TestWorkspaceCloneDoesNotWaitForSourceRow(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ownerID := newBlobTestUser(t, s, "u_clone_unlocked_workspace_source")
	targetID := newBlobTestUser(t, s, "u_clone_unlocked_workspace_target")
	source, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Unlocked workspace clone", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, source.ID); err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	material, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, WorkspaceID: source.ID, Kind: "note",
		Title: "Locked projected material", Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	blocker, err := s.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback(context.Background())
	if _, err := blocker.Exec(ctx, `SELECT id FROM workspaces WHERE id=$1 FOR UPDATE`, source.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := blocker.Exec(ctx, `SELECT id FROM materials WHERE id=$1 FOR UPDATE`, material.ID); err != nil {
		t.Fatal(err)
	}

	cloneCtx, cloneCancel := context.WithTimeout(ctx, 2*time.Second)
	defer cloneCancel()
	if _, err := s.CloneWorkspace(cloneCtx, targetID, source.ID, WorkspaceCreate{Name: "Clone"}); err != nil {
		t.Fatalf("clone waited for source workspace row: %v", err)
	}
}

// A suspended owner's shared content is no clone source, as a deleted or
// deletion-pending owner's is not, it leaves Explore, and a member cannot copy
// into that owner's workspace; a copy made before the suspension is the
// cloner's and stays readable (Epo 2026-10-16). Security regression: fails if
// a clone or Explore still reaches the owner's content, or a refusal answers
// the owner's account state.
func TestSuspendedOwnerHidesCloneSources(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_clone_suspended_source")
	targetID := newBlobTestUser(t, s, "u_clone_suspended_target")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Suspended source", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, workspace.ID); err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
		Kind: "note", Title: "Suspended shared material", Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	earlier, _, err := s.CloneMaterial(ctx, targetID, source.ID, CloneTarget{Name: "Earlier copy"})
	if err != nil {
		t.Fatal(err)
	}
	lockOwner(t, s, ownerID, "suspended")

	if _, _, err := s.CloneMaterial(ctx, targetID, source.ID, CloneTarget{Name: "Clone"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("material clone from a suspended owner = %v, want not found", err)
	}
	if _, err := s.CloneWorkspace(ctx, targetID, workspace.ID, WorkspaceCreate{Name: "Clone"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("workspace clone from a suspended owner = %v, want not found", err)
	}
	if _, _, err := s.CloneMaterial(ctx, targetID, earlier.ID, CloneTarget{WorkspaceID: workspace.ID, Name: "Back"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("copy into a suspended owner's workspace = %v, want not found", err)
	}
	if explore := exploreIDs(explored(t, s, ExploreFilter{Kind: "workspace", Author: ownerID})); slices.Contains(explore, workspace.ID) {
		t.Fatalf("explore = %v, want the workspace left out", explore)
	}
	if role, err := s.MaterialEffectiveRole(ctx, targetID, earlier.ID); err != nil || role != RoleOwner {
		t.Fatalf("earlier copy role = %q (%v), want the cloner's own", role, err)
	}
}

func TestRewriteCardIDs(t *testing.T) {
	source, err := materialdoc.FlashcardsDocument([]materialdoc.Card{
		{ID: "c_old_1", Front: "A", Back: "B"},
		{ID: "c_old_2", Front: "C", Back: "D"},
	})
	if err != nil {
		t.Fatal(err)
	}
	doc, err := materialdoc.Parse(source)
	if err != nil {
		t.Fatal(err)
	}
	flashcards := doc.Value[0]
	card := flashcards["children"].([]any)[0].(map[string]any)
	front := card["children"].([]any)[0].(map[string]any)
	front["children"] = []any{map[string]any{"text": "A", "comment": "disc_1"}}
	source, err = materialdoc.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}

	cloned, ids, err := rewriteCardIDs("FlashcardSet", source)
	if err != nil {
		t.Fatal(err)
	}
	if len(ids) != 2 || ids[0] == "c_old_1" || ids[1] == "c_old_2" || ids[0] == ids[1] {
		t.Fatalf("expected two fresh unique ids, got %#v", ids)
	}
	cards, err := materialdoc.ExtractFlashcards(cloned)
	if err != nil {
		t.Fatal(err)
	}
	if cards[0].ID != ids[0] || cards[0].Front != "A" || cards[0].Back != "B" {
		t.Fatalf("cloned card content changed: %#v", cards[0])
	}
	if strings.Contains(cloned, `"comment":"disc_1"`) {
		t.Fatalf("cloning persisted a runtime comment decoration: %s", cloned)
	}
}

func TestCloneMaterialRewritesFlashcardIDs(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	sourceUserID := uid("u_clone_source")
	targetUserID := uid("u_clone_target")
	for _, user := range []struct {
		id   string
		tier PlanTier
	}{
		{id: sourceUserID, tier: PlanPro},
		{id: targetUserID, tier: PlanFree},
	} {
		if _, err := s.pool.Exec(ctx, `INSERT INTO users
			(id,name,email,plan_tier,subscription_status)
			VALUES ($1,'Clone Test',$2,$3,'active')`,
			user.id,
			fmt.Sprintf("%s@example.test", user.id),
			user.tier,
		); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_, _ = s.pool.Exec(context.Background(), `DELETE FROM users WHERE id=ANY($1)`,
			[]string{sourceUserID, targetUserID})
	})

	// A shared set's card film is its owner's, which its readers play (Epo
	// 2026-12-18), so a reader's clone copies it as their own file (Epo
	// 2026-12-22).
	film := filmCopyFilm(t, s, "", sourceUserID, "wave.cmv", 10, false)
	content, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{
		ID: "source-card", Front: "front", Back: "back", BackFilm: &materialdoc.CardFilm{FileID: film},
	}})
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: sourceUserID, Kind: "flashcards", Title: "Clone retention",
		Content: content, Privacy: PrivacyPublic,
	})
	if err != nil {
		t.Fatal(err)
	}
	cloned, _, err := s.CloneMaterial(ctx, targetUserID, source.ID, CloneTarget{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	clonedCards, err := materialdoc.ExtractFlashcards(cloned.Content)
	if err != nil {
		t.Fatal(err)
	}
	if len(clonedCards) != 1 || clonedCards[0].ID == "source-card" {
		t.Fatalf("clone current content card IDs were not rewritten: %#v", clonedCards)
	}
	copies := filmCopyRows(t, s, `workspace_id IS NULL AND user_id=$1`, targetUserID)
	if back := clonedCards[0].BackFilm; len(copies) != 1 || back == nil || back.FileID != copies[0].id ||
		!slices.Equal(copies[0].copiedFrom, []string{film}) {
		t.Fatalf("set clone card film %+v, copies %+v", clonedCards[0].BackFilm, copies)
	}
}

func TestCloneMaterialUsesProjectionAndRehomesReferencedAssets(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	sourceUserID := uid("u_clone_media_source")
	targetUserID := uid("u_clone_media_target")
	for _, id := range []string{sourceUserID, targetUserID} {
		if _, err := s.pool.Exec(ctx, `INSERT INTO users (id,name,email)
			VALUES ($1,'Clone Media Test',$2)`, id, fmt.Sprintf("%s@example.test", id)); err != nil {
			t.Fatal(err)
		}
	}
	t.Cleanup(func() {
		_, _ = s.pool.Exec(context.Background(), `DELETE FROM users WHERE id=ANY($1)`,
			[]string{sourceUserID, targetUserID})
	})

	workspace, err := s.CreateWorkspace(ctx, sourceUserID, WorkspaceCreate{Name: "Shared media", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, workspace.ID); err != nil {
		t.Fatal(err)
	}
	sourceAssetID := uid("asset")
	objectPath := "editor-assets/" + sourceAssetID + ".png"
	if _, err := s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id,workspace_id,user_id,created_by,name,purpose,object_path,content_type,
		 size_bytes,status,etag,completed_at)
		VALUES ($1,$2,$3,$3,'diagram.png','image',$4,'image/png',128,'ready','etag',now())`,
		sourceAssetID, workspace.ID, sourceUserID, objectPath); err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.Marshal(materialdoc.Envelope{
		SchemaVersion: materialdoc.SchemaVersion,
		Value: []map[string]any{{
			"type": "img", "id": "media", "assetId": sourceAssetID,
			"children": []any{map[string]any{"text": ""}},
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: sourceUserID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
		Kind: "note", Title: "Media note", Content: content,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Durable Yjs is ahead of the SQL projection. Cloning intentionally reads
	// materials.content and must neither wait for nor inspect this row.
	if _, err := s.pool.Exec(ctx, `INSERT INTO material_yjs_documents
		(material_id,state,stored_version,projected_version)
		VALUES ($1,$2,2,1)`, source.ID, []byte{1}); err != nil {
		t.Fatal(err)
	}

	cloned, _, err := s.CloneMaterial(ctx, targetUserID, source.ID, CloneTarget{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	if cloned.WorkspaceID != "" || cloned.Privacy != PrivacyPrivate {
		t.Fatalf("clone workspace=%q privacy=%q, want standalone private", cloned.WorkspaceID, cloned.Privacy)
	}
	if strings.Contains(cloned.Content, sourceAssetID) {
		t.Fatalf("clone retained source workspace asset id: %s", cloned.Content)
	}
	var clonedAssetID, clonedWorkspaceID, clonedMaterialID, clonedPath string
	if err := s.pool.QueryRow(ctx, `SELECT id, COALESCE(workspace_id,''),
		COALESCE(material_id,''), object_path FROM editor_assets WHERE material_id=$1`,
		cloned.ID).Scan(&clonedAssetID, &clonedWorkspaceID, &clonedMaterialID, &clonedPath); err != nil {
		t.Fatal(err)
	}
	if clonedAssetID == sourceAssetID || clonedWorkspaceID != "" ||
		clonedMaterialID != cloned.ID || clonedPath != objectPath ||
		!strings.Contains(cloned.Content, clonedAssetID) {
		t.Fatalf("standalone asset id=%q workspace=%q material=%q path=%q content=%s",
			clonedAssetID, clonedWorkspaceID, clonedMaterialID, clonedPath, cloned.Content)
	}
	var clonedYjs bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM material_yjs_documents WHERE material_id=$1)`, cloned.ID).Scan(&clonedYjs); err != nil {
		t.Fatal(err)
	}
	if clonedYjs {
		t.Fatal("clone eagerly created durable Yjs state")
	}
}

// Attribution travels with every copy, for files as well as materials: a clone
// that dropped it would strip the source books' licence credit.
func TestCloneCarriesProvenanceThroughBothPaths(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_clone_prov_source")
	targetID := newBlobTestUser(t, s, "u_clone_prov_target")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Curated source", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, workspace.ID); err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.Marshal(materialdoc.Empty())
	if err != nil {
		t.Fatal(err)
	}
	provenance := &Provenance{
		Books: []ProvenanceBook{{
			ID: "ahss", Title: "Advanced High School Statistics", Authors: []string{"Diez"},
			Version: 2, License: "CC BY-SA 4.0", ExcerptIDs: []string{"e_1"},
		}},
		License: "CC BY-SA 4.0",
	}
	source, err := s.CreateMaterial(ctx, Material{
		CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
		Kind: "note", Title: "Curated note", Content: content, Provenance: provenance,
	})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(provenance)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `INSERT INTO files
		(id, workspace_id, user_id, created_by, name, status, size_bytes, provenance)
		VALUES ($1,$2,$3,$3,'curated.md','ready',10,$4)`,
		uid("f"), workspace.ID, ownerID, encoded); err != nil {
		t.Fatal(err)
	}

	materialClone, _, err := s.CloneMaterial(ctx, targetID, source.ID, CloneTarget{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	if materialClone.Provenance == nil || len(materialClone.Provenance.Books) != 1 ||
		materialClone.Provenance.Books[0].ID != "ahss" ||
		materialClone.Provenance.License != "CC BY-SA 4.0" {
		t.Fatalf("material clone provenance = %+v", materialClone.Provenance)
	}

	workspaceClone, err := s.CloneWorkspace(ctx, targetID, workspace.ID, WorkspaceCreate{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	refs, err := s.ListMaterialRefs(ctx, "", workspaceClone.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(refs) != 1 || refs[0].Provenance == nil ||
		refs[0].Provenance.Books[0].ID != "ahss" {
		t.Fatalf("workspace clone material provenance = %+v", refs)
	}
	files, err := s.ListFiles(ctx, "", workspaceClone.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 1 || files[0].Provenance == nil ||
		files[0].Provenance.Books[0].ID != "ahss" ||
		files[0].Provenance.License != "CC BY-SA 4.0" {
		t.Fatalf("workspace clone file provenance = %+v", files)
	}
}

// A workspace clone points a card face's film at the film file's copy, and
// drops a film it did not copy, along with the visual in its set's preview.
func TestWorkspaceCloneMovesCardFilms(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	ownerID := newBlobTestUser(t, s, "u_card_film_source")
	targetID := newBlobTestUser(t, s, "u_card_film_target")
	workspace, err := s.CreateWorkspace(ctx, ownerID, WorkspaceCreate{Name: "Films", Tags: nil})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx,
		`UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, workspace.ID); err != nil {
		t.Fatal(err)
	}
	filmID := uid("f")
	if _, err := s.pool.Exec(ctx, `INSERT INTO files
		(id, workspace_id, user_id, created_by, name, kind, status, size_bytes, blob_path)
		VALUES ($1,$2,$3,$3,'wave.cmv','film','ready',10,'films/' || $1)`,
		filmID, workspace.ID, ownerID); err != nil {
		t.Fatal(err)
	}
	// A trashed film is not copied: the card that held it keeps its text.
	trashedID := uid("f")
	if _, err := s.pool.Exec(ctx, `INSERT INTO files
		(id, workspace_id, user_id, created_by, name, kind, status, size_bytes, blob_path,
			trashed_at, trash_episode_id, purge_after)
		VALUES ($1,$2,$3,$3,'gone.cmv','film','ready',10,'films/' || $1,
			now(), 'ep_gone', now() + interval '30 days')`,
		trashedID, workspace.ID, ownerID); err != nil {
		t.Fatal(err)
	}
	for title, film := range map[string]string{"Waves": filmID, "Gone": trashedID} {
		content, err := materialdoc.FlashcardsDocument([]materialdoc.Card{
			{ID: "c", Front: "Wave", Film: &materialdoc.CardFilm{FileID: film}},
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.CreateMaterial(ctx, Material{
			CreatedBy: ownerID, WorkspaceID: workspace.ID, WorkspaceName: workspace.Name,
			Kind: "flashcards", Title: title, Content: content,
		}); err != nil {
			t.Fatal(err)
		}
	}
	clone, err := s.CloneWorkspace(ctx, targetID, workspace.ID, WorkspaceCreate{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	files, err := s.ListFiles(ctx, "", clone.ID)
	if err != nil || len(files) != 1 {
		t.Fatalf("cloned files = %+v, %v", files, err)
	}
	refs, err := s.ListMaterialRefs(ctx, "", clone.ID)
	if err != nil || len(refs) != 2 {
		t.Fatalf("cloned materials = %+v, %v", refs, err)
	}
	for _, ref := range refs {
		set, err := s.GetMaterial(ctx, ref.ID)
		if err != nil {
			t.Fatal(err)
		}
		cards, err := materialdoc.ExtractFlashcards(set.Content)
		if err != nil {
			t.Fatal(err)
		}
		var preview struct{ HasVisual bool }
		if err := s.pool.QueryRow(ctx, `SELECT preview FROM materials WHERE id=$1`, ref.ID).Scan(&preview); err != nil {
			t.Fatal(err)
		}
		if ref.Title == "Gone" {
			// Its only visual was the dropped film, so its preview shows none.
			if cards[0].Film != nil || cards[0].Front != "Wave" || preview.HasVisual {
				t.Fatalf("set without its film = %+v, preview %+v", cards, preview)
			}
			continue
		}
		if cards[0].Film == nil || cards[0].Film.FileID != files[0].ID || files[0].ID == filmID || !preview.HasVisual {
			t.Fatalf("cloned card = %+v, preview %+v; want the film's copy %s", cards, preview, files[0].ID)
		}
	}
}
