package store

import (
	"context"
	"fmt"
	"slices"
	"testing"
)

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
