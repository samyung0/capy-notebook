package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"
)

// A film plays for whoever can open the item someone who manages it linked it
// in (Epo 2026-12-24): from any workspace, hidden or not, and still after the
// linker leaves or the film's workspace turns private. A film id written by one
// who does not manage it opens nothing, nor one taken out of the item, trashed
// or of a closed account.
func TestLinkedFilmsPlayInTheirItem(t *testing.T) {
	f := newAssignmentFixture(t, "film-links")
	ctx := context.Background()
	private, err := f.s.CreateWorkspace(ctx, f.user, WorkspaceCreate{Name: "Private"})
	if err != nil {
		t.Fatal(err)
	}
	itemCloneMember(t, f.s, private.ID, f.editor, "editor")
	film := filmCopyFilm(t, f.s, private.ID, f.user, "wave.cmv", 100, true)
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Waves", Content: filmCopyNote(t)})
	if err != nil {
		t.Fatal(err)
	}
	// Saved by other, who edits the class and does not reach the film's workspace.
	save := func(films ...string) {
		t.Helper()
		content := filmCopyNote(t, films...)
		if _, err := f.s.UpdateMaterial(ctx, note.ID, MaterialPatch{Content: &content, UpdatedBy: f.other}); err != nil {
			t.Fatal(err)
		}
	}
	plays := func(what string, want bool) {
		t.Helper()
		if _, err := f.s.MaterialFilm(ctx, note.ID, film); (err == nil) != want || err != nil && !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: plays = %v, want %v", what, err, want)
		}
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspace_members SET role='editor' WHERE workspace_id=$1 AND user_id=$2`, f.ws.ID, f.other); err != nil {
		t.Fatal(err)
	}
	if err := f.s.LinkFilms(ctx, f.other, note.ID, []string{film}); err != nil {
		t.Fatal(err)
	}
	save(film)
	plays("a film its writer can't manage", false)
	if err := f.s.LinkFilms(ctx, f.editor, note.ID, []string{film}); err != nil {
		t.Fatal(err)
	}
	plays("linked by an editor of its workspace", true)
	if _, err := f.s.pool.Exec(ctx, `DELETE FROM workspace_members WHERE user_id=$1`, f.editor); err != nil {
		t.Fatal(err)
	}
	save(film)
	plays("once the linker left", true)
	save()
	plays("taken out of the note", false)
	// Undone by other, who does not manage it: the note's room asks AdoptFilms.
	kept, out, err := f.s.AdoptFilms(ctx, f.other, f.ws.ID, note.ID, []string{film}, mustPlanLimits(t, f.s, PlanFree))
	if err != nil || kept[film] != film || len(out.Dropped) != 0 || out.Files != 0 {
		t.Fatalf("an undo keeps %v, %+v, %v", kept, out, err)
	}
	save(film)
	plays("brought back by an undo", true)
	if err := f.s.LinkFilms(ctx, f.viewer, note.ID, []string{film}); err == nil {
		t.Fatal("a viewer links a film")
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, f.user); err != nil {
		t.Fatal(err)
	}
	plays("of a suspended account", false)
	if _, err := f.s.pool.Exec(ctx, `UPDATE users SET suspended_at=NULL, suspended_reason=NULL WHERE id=$1`, f.user); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.TrashFile(ctx, f.user, film, AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	plays("in the trash", false)
}

// Publishing a graded quiz opens the films its quiz's links open and the
// class's, not one a co-teacher only wrote the id of though the publisher
// manages it. A republish without a film stops it, unless a submitted copy
// shows it.
func TestPublishedFilmsFollowTheirQuiz(t *testing.T) {
	f := newAssignmentFixture(t, "published-films")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	film := filmCopyFilm(t, f.s, "", f.user, "wave.cmv", 100, false)
	qs := frozenFixture(t)
	qs[0]["stem"] = []any{filmBlock(film)}
	form := f.form(t, now.Add(time.Hour))
	form.Questions, form.Draft = nil, true
	graded, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	quizID := *graded.Manage.QuizID
	if err := f.s.LinkFilms(ctx, f.editor, quizID, []string{film}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.PublishAssignment(ctx, f.user, graded.ID, f.snapshot(qs), now); err != nil {
		t.Fatal(err)
	}
	plays := func(what, user string, want bool) {
		t.Helper()
		if _, err := f.s.AssignmentFilm(ctx, user, graded.ID, film); (err == nil) != want || err != nil && !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: plays = %v, want %v", what, err, want)
		}
	}
	republish := func(qs []map[string]any) {
		t.Helper()
		if _, err := f.s.RepublishAssignment(ctx, f.user, graded.ID, f.snapshot(qs), now); err != nil {
			t.Fatal(err)
		}
	}
	plays("written by a co-teacher", f.editor, false)
	if err := f.s.LinkFilms(ctx, f.user, quizID, []string{film}); err != nil {
		t.Fatal(err)
	}
	republish(qs)
	plays("linked by its manager", f.editor, true)
	plays("before Start", f.viewer, false)
	republish(frozenFixture(t))
	plays("dropped by a republish", f.editor, false)
	republish(qs)
	run, err := f.s.StartAssignment(ctx, f.viewer, graded.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	plays("once started", f.viewer, true)
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{}, now); err != nil {
		t.Fatal(err)
	}
	republish(frozenFixture(t))
	plays("in a submitted copy", f.viewer, true)
}

// A canvas's film cards play for whoever opens it (Epo 2026-12-24, "Films on
// canvases"), a hidden one too.
func TestCanvasFilmsPlay(t *testing.T) {
	f := newAssignmentFixture(t, "canvas-films")
	ctx := context.Background()
	canvas, err := f.s.CreateCanvas(ctx, f.user, "Board", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET canvas_shared=true WHERE id=$1`, canvas.ID); err != nil {
		t.Fatal(err)
	}
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 100, true)
	if err := f.s.LinkFilms(ctx, f.user, canvas.ID, []string{film}); err != nil {
		t.Fatal(err)
	}
	if role, err := f.s.MaterialEffectiveRole(ctx, f.viewer, canvas.ID); err != nil || role == "" {
		t.Fatalf("the member's canvas = %q, %v", role, err)
	}
	if _, err := f.s.MaterialFilm(ctx, canvas.ID, film); err != nil {
		t.Fatalf("the canvas's film = %v", err)
	}
}

// The items a film is shown in are named to whoever manages it before it goes
// (Epo 2026-12-24, "warn for any item"): those they edit by title, the rest
// counted; none to someone who does not manage it. For a workspace, its films'
// items elsewhere.
func TestFilmsShownIn(t *testing.T) {
	f := newAssignmentFixture(t, "films-shown-in")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	home, err := f.s.CreateWorkspace(ctx, f.user, WorkspaceCreate{Name: "Home"})
	if err != nil {
		t.Fatal(err)
	}
	itemCloneMember(t, f.s, home.ID, f.editor, "editor")
	film := filmCopyFilm(t, f.s, home.ID, f.user, "wave.cmv", 100, false)
	unused := filmCopyFilm(t, f.s, home.ID, f.user, "unused.cmv", 100, false)
	noted := func(owner, workspaceID, title string) {
		t.Helper()
		if _, err := f.s.CreateMaterial(ctx, Material{CreatedBy: owner, WorkspaceID: workspaceID,
			Kind: "note", Title: title, Content: filmCopyNote(t, film)}); err != nil {
			t.Fatal(err)
		}
	}
	noted(f.user, home.ID, "Waves")
	noted(f.editor, "", "Mine")
	// One who only knows its id shows nothing with it.
	noted(f.viewer, "", "Planted")
	qs := frozenFixture(t)
	qs[0]["stem"] = []any{filmBlock(film)}
	form := f.form(t, now.Add(time.Hour))
	form.Title, form.Questions = "Test", nil
	form.Draft = true
	graded, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.PublishAssignment(ctx, f.user, graded.ID, f.snapshot(qs), now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	shown := func(user string, files []string, workspaceID string, others int, want ...string) {
		t.Helper()
		use, err := f.s.FilmsShownIn(ctx, user, files, workspaceID)
		if err != nil {
			t.Fatal(err)
		}
		var titles []string
		for _, item := range use.Items {
			titles = append(titles, item.Title)
		}
		if !slices.Equal(titles, want) || use.Others != others {
			t.Fatalf("%s is told %q and %d others, want %q and %d", user, titles, use.Others, want, others)
		}
	}
	shown(f.user, []string{unused, film}, "", 1, "Test", "Waves")
	shown(f.editor, []string{film}, "", 0, "Mine", "Test", "Waves")
	shown(f.viewer, []string{film}, "", 0)
	shown(f.user, []string{unused}, "", 0)
	shown(f.user, nil, home.ID, 1, "Test")
}

// filmLinkTrash puts fileID in the Trash.
func filmLinkTrash(t *testing.T, s *Store, fileID string) {
	t.Helper()
	if _, err := s.pool.Exec(context.Background(), `UPDATE files SET trashed_at=now(), trash_episode_id='ep_'||id,
		purge_after=now() + interval '30 days' WHERE id=$1`, fileID); err != nil {
		t.Fatal(err)
	}
}

// A slide's film link plays the film's copy in the deck's own place (Epo
// 2026-12-22, "Resolve through the copy", then the review's fixes):
//   - the source deck plays its own film by the link; once that film is
//     trashed, a live copy of it there, and once that goes too, the link;
//   - a workspace clone's deck plays the copy made straight from the film,
//     though a duplicate's copy is newer, and a clone of that clone plays the
//     copy fewest clones from the film ("Direct copy across chains");
//   - a copy hidden from members answers an editor alone;
//   - a link with no copy answers itself.
func TestSlideFilmResolvesThroughCopies(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_slide_film_owner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Slides"})
	if err != nil {
		t.Fatal(err)
	}
	film := filmCopyFilm(t, s, source.ID, owner, "wave.cmv", 10, false)
	// A Clone to… duplicate of it beside it.
	duplicate := filmCopyFilm(t, s, source.ID, owner, "wave (copy).cmv", 10, false)
	if _, err := s.pool.Exec(ctx, `UPDATE files SET copied_from=ARRAY[$2] WHERE id=$1`, duplicate, film); err != nil {
		t.Fatal(err)
	}
	deck, err := s.createReadyFile(ctx, source.ID, owner, "deck.pptx", "slides", nil, "", 10, "sources/"+uid("deck"))
	if err != nil {
		t.Fatal(err)
	}
	plays := func(deckID, link string, canEdit bool, want, what string) {
		t.Helper()
		if got, err := s.SlideFilmFile(ctx, deckID, link, canEdit); err != nil || got != want {
			t.Fatalf("%s: plays %q, %v; want %q", what, got, err, want)
		}
	}
	plays(deck.ID, film, false, film, "the source deck")

	copied, err := s.CloneWorkspace(ctx, owner, source.ID, WorkspaceCreate{Name: "Slides copy"})
	if err != nil {
		t.Fatal(err)
	}
	var deckCopy string
	if err := s.pool.QueryRow(ctx, `SELECT id FROM files WHERE workspace_id=$1 AND kind='slides'`, copied.ID).Scan(&deckCopy); err != nil {
		t.Fatal(err)
	}
	var direct, duplicates string
	for _, c := range filmCopyRows(t, s, `workspace_id=$1`, copied.ID) {
		switch {
		case slices.Equal(c.copiedFrom, []string{film}):
			direct = c.id
		case slices.Equal(c.copiedFrom, []string{film, duplicate}):
			duplicates = c.id
		}
	}
	if direct == "" || duplicates == "" {
		t.Fatalf("film copies: direct %q, the duplicate's %q", direct, duplicates)
	}
	// One clone writes both at one time: the duplicate's copy made newer
	// still loses to the direct one.
	if _, err := s.pool.Exec(ctx, `UPDATE files SET added_at=added_at + interval '1 second' WHERE id=$1`, duplicates); err != nil {
		t.Fatal(err)
	}
	plays(deckCopy, film, false, direct, "the deck's copy")
	plays(deckCopy, "f_nowhere", false, "f_nowhere", "a link with no copy")

	// A clone of the clone: neither copy has the film last in its lineage,
	// and the duplicate's line is a clone longer.
	again, err := s.CloneWorkspace(ctx, owner, copied.ID, WorkspaceCreate{Name: "Slides copy copy"})
	if err != nil {
		t.Fatal(err)
	}
	var deckAgain, directAgain, duplicatesAgain string
	if err := s.pool.QueryRow(ctx, `SELECT id FROM files WHERE workspace_id=$1 AND kind='slides'`, again.ID).Scan(&deckAgain); err != nil {
		t.Fatal(err)
	}
	for _, c := range filmCopyRows(t, s, `workspace_id=$1`, again.ID) {
		switch {
		case slices.Equal(c.copiedFrom, []string{film, direct}):
			directAgain = c.id
		case slices.Equal(c.copiedFrom, []string{film, duplicate, duplicates}):
			duplicatesAgain = c.id
		}
	}
	if directAgain == "" || duplicatesAgain == "" {
		t.Fatalf("second clone's film copies: direct %q, the duplicate's %q", directAgain, duplicatesAgain)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE files SET added_at=added_at + interval '1 second' WHERE id=$1`, duplicatesAgain); err != nil {
		t.Fatal(err)
	}
	plays(deckAgain, film, false, directAgain, "the second clone's deck")

	if _, err := s.pool.Exec(ctx, `UPDATE files SET hidden=true WHERE id=$1`, direct); err != nil {
		t.Fatal(err)
	}
	plays(deckCopy, film, true, direct, "an editor, the direct copy hidden")
	plays(deckCopy, film, false, duplicates, "a viewer, the direct copy hidden")
	if _, err := s.pool.Exec(ctx, `UPDATE files SET hidden=true WHERE id=$1`, duplicates); err != nil {
		t.Fatal(err)
	}
	plays(deckCopy, film, false, film, "a viewer, every copy hidden")

	filmLinkTrash(t, s, film)
	plays(deck.ID, film, false, duplicate, "the source deck, its film trashed")
	filmLinkTrash(t, s, duplicate)
	plays(deck.ID, film, false, film, "the source deck, film and copy trashed")
}

// A file keeps its nearest 32 ancestors (Epo 2026-12-22, "Cap lineage at
// 32"): a copy of one holding 32 takes the last 31 and the file itself.
func TestCloneLineageKeepsTheNearest32(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_lineage_owner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Lineage"})
	if err != nil {
		t.Fatal(err)
	}
	film := filmCopyFilm(t, s, source.ID, owner, "wave.cmv", 10, false)
	ancestors := make([]string, copiedFromMax)
	for i := range ancestors {
		ancestors[i] = fmt.Sprintf("f_ancestor_%02d", i)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE files SET copied_from=$2 WHERE id=$1`, film, ancestors); err != nil {
		t.Fatal(err)
	}
	clone, _, err := s.CloneFile(ctx, owner, film, CloneTarget{WorkspaceID: source.ID, Name: "wave (copy).cmv"})
	if err != nil {
		t.Fatal(err)
	}
	var lineage []string
	if err := s.pool.QueryRow(ctx, `SELECT copied_from FROM files WHERE id=$1`, clone.ID).Scan(&lineage); err != nil {
		t.Fatal(err)
	}
	if want := append(slices.Clone(ancestors[1:]), film); !slices.Equal(lineage, want) {
		t.Fatalf("lineage = %v, want %v", lineage, want)
	}
}
