package store

import (
	"context"
	"testing"
)

// A slide's film link plays the film's copy in the deck's own place (Epo
// 2026-12-22, "Resolve through the copy"): after a workspace clone the deck's
// copy answers the film's copy for the original's id; in the original's
// workspace the link answers itself, and a link with no copy answers itself.
func TestSlideFilmResolvesThroughCopies(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_slide_film_owner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Slides"})
	if err != nil {
		t.Fatal(err)
	}
	film := filmCopyFilm(t, s, source.ID, owner, "wave.cmv", 10, false)
	deck, err := s.createReadyFile(ctx, source.ID, owner, "deck.pptx", "slides", nil, "", 10, "sources/"+uid("deck"))
	if err != nil {
		t.Fatal(err)
	}
	if got, err := s.SlideFilmFile(ctx, deck.ID, film); err != nil || got != film {
		t.Fatalf("the source deck plays %q, %v; want its own film", got, err)
	}
	copied, err := s.CloneWorkspace(ctx, owner, source.ID, WorkspaceCreate{Name: "Slides copy"})
	if err != nil {
		t.Fatal(err)
	}
	var deckCopy string
	if err := s.pool.QueryRow(ctx, `SELECT id FROM files WHERE workspace_id=$1 AND kind='slides'`, copied.ID).Scan(&deckCopy); err != nil {
		t.Fatal(err)
	}
	filmCopies := filmCopyRows(t, s, `workspace_id=$1`, copied.ID)
	if len(filmCopies) != 1 {
		t.Fatalf("film copies = %+v", filmCopies)
	}
	if got, err := s.SlideFilmFile(ctx, deckCopy, film); err != nil || got != filmCopies[0].id {
		t.Fatalf("the deck's copy plays %q, %v; want the film's copy %s", got, err, filmCopies[0].id)
	}
	if got, err := s.SlideFilmFile(ctx, deckCopy, "f_nowhere"); err != nil || got != "f_nowhere" {
		t.Fatalf("a link with no copy = %q, %v", got, err)
	}
}
