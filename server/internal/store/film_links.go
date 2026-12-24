package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// Film links (Epo 2026-12-24, asset links): whoever can open an item plays the
// films in it, hidden ones and ones of a workspace they are not in included,
// once someone who manages the film linked it: its uploader, or an owner or
// editor of its workspace. file_links records each film an item shows
// (migration 0229). They get the film in that item alone, never its file.

// managesFilmSQL is whether user (a parameter or column) manages film f.
func managesFilmSQL(user string) string {
	return `(f.user_id=` + user + ` OR f.workspace_id IS NOT NULL AND workspace_item_visible(true, f.workspace_id, ` + user + `))`
}

// ownFilmSQL is a film f of its own: not a bank question's, nor a member's
// answer.
const ownFilmSQL = `f.kind='film' AND f.bank_question_id IS NULL AND f.submission_position IS NULL`

// editorsManageFilmSQL is whether everyone who can edit material m manages
// film f, so that its save links it whoever wrote it: a workspace item's
// editors manage that workspace's films, an item outside workspaces has its
// owner alone, and a canvas its creator and, once shared, the editors of the
// workspace it was drawn in.
var editorsManageFilmSQL = `CASE WHEN m.workspace_id IS NOT NULL THEN f.workspace_id IS NOT DISTINCT FROM m.workspace_id
	ELSE (m.canvas_workspace_id IS NULL OR f.workspace_id IS NOT DISTINCT FROM m.canvas_workspace_id)
		AND ` + managesFilmSQL("m.owner_user_id") + ` END`

// fileOwnerLiveSQL is whether the account that owns file f (its workspace's
// owner, else its uploader) is neither closed nor suspended.
const fileOwnerLiveSQL = `EXISTS (SELECT 1 FROM users fo
	WHERE fo.id=COALESCE((SELECT fw.user_id FROM workspaces fw WHERE fw.id=f.workspace_id), f.user_id)
		AND fo.deleted_at IS NULL AND fo.deletion_requested_at IS NULL AND fo.suspended_at IS NULL)`

// linkFilmsTx records that material materialID shows the films ids, which
// actorID put there, or "" for a room's save, whose writer is not known. The
// link opens them to the item's readers when actorID, or else everyone who can
// edit the item, manages them; one that opens keeps doing so.
func linkFilmsTx(ctx context.Context, tx pgx.Tx, materialID, actorID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO file_links (file_id, material_id, opens)
		SELECT f.id, m.id, `+editorsManageFilmSQL+` OR `+managesFilmSQL("$3::text")+`
		FROM materials m JOIN files f ON f.id=ANY($2) AND `+ownFilmSQL+`
		WHERE m.id=$1 ORDER BY f.id
		ON CONFLICT (material_id, file_id) DO UPDATE SET opens=file_links.opens OR excluded.opens, shown=true
			WHERE NOT file_links.shown OR excluded.opens AND NOT file_links.opens`, materialID, ids, actorID)
	return err
}

// syncFilmLinksTx is linkFilmsTx for a write of material materialID's whole
// content, whose films are ids: a film it no longer shows stops opening, its
// row kept for an undo to bring back. Every content write calls it, as
// pruneMaterialAssetsTx.
func syncFilmLinksTx(ctx context.Context, tx pgx.Tx, materialID, actorID string, ids []string) error {
	if _, err := tx.Exec(ctx, `UPDATE file_links SET shown=false
		WHERE material_id=$1 AND shown AND NOT (file_id=ANY($2::text[]))`, materialID, append([]string{}, ids...)); err != nil {
		return err
	}
	return linkFilmsTx(ctx, tx, materialID, actorID, ids)
}

// LinkFilms records the films ids actorID puts in an item they edit whose
// save does not say who wrote it: a quiz, a set or a canvas (a note's insert
// goes through AdoptFilms). They open at once, for whoever has the item open; a
// save without them takes them back.
func (s *Store) LinkFilms(ctx context.Context, actorID, materialID string, ids []string) error {
	if err := s.AssertMaterialEditor(ctx, actorID, materialID); err != nil {
		return err
	}
	return s.inTx(ctx, func(tx pgx.Tx) error {
		// The item before its links, as its save takes them.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM materials WHERE id=$1 FOR KEY SHARE`, materialID); err != nil {
			return err
		}
		return linkFilmsTx(ctx, tx, materialID, actorID, ids)
	})
}

// linkContentFilmsTx is syncFilmLinksTx for content written whole by actorID.
func linkContentFilmsTx(ctx context.Context, tx pgx.Tx, materialID, actorID, content string) error {
	ids, err := materialdoc.FilmFileIDs(content)
	if err != nil {
		return err
	}
	return syncFilmLinksTx(ctx, tx, materialID, actorID, ids)
}

// openFilmsTx is every film material materialID's links open, one it no longer
// shows too.
func openFilmsTx(ctx context.Context, tx pgx.Tx, materialID string) ([]string, error) {
	rows, err := tx.Query(ctx, `SELECT file_id FROM file_links WHERE material_id=$1 AND opens`, materialID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// linkAssignmentFilmsTx records the films ids of assignment id's frozen
// questions: each opens when it is the class's or its quiz's own link opens it,
// never for the publisher managing it, who may not have put it there. One a
// republish drops stops opening unless a submitted copy shows it.
func linkAssignmentFilmsTx(ctx context.Context, tx pgx.Tx, id string, ids []string) error {
	if _, err := tx.Exec(ctx, `UPDATE file_links l SET shown=false
		WHERE l.assignment_id=$1 AND l.shown AND NOT (l.file_id=ANY($2::text[])) AND NOT EXISTS (
			SELECT 1 FROM attempts t WHERE t.assignment_id=$1 AND t.submitted_at IS NOT NULL
				AND strpos(t.questions::text, l.file_id)>0)`, id, append([]string{}, ids...)); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO file_links (file_id, assignment_id, opens)
		SELECT f.id, a.id, f.workspace_id IS NOT DISTINCT FROM a.workspace_id
			OR EXISTS (SELECT 1 FROM file_links l WHERE l.file_id=f.id AND l.opens AND l.material_id=a.source_quiz_id)
		FROM assignments a JOIN files f ON f.id=ANY($2::text[]) AND `+ownFilmSQL+`
		WHERE a.id=$1 ORDER BY f.id
		ON CONFLICT (assignment_id, file_id) DO UPDATE SET opens=file_links.opens OR excluded.opens, shown=true
			WHERE NOT file_links.shown OR excluded.opens AND NOT file_links.opens`, id, append([]string{}, ids...))
	return err
}

// ItemFilmFile is a film played through an item: its object, its display
// settings and its first-frame thumbnail ("" when it has none).
type ItemFilmFile struct {
	Path         string
	Display      *FilmDisplay
	ThumbnailKey string
}

// itemFilm reads film fileID through a link of item id that where picks.
func (s *Store) itemFilm(ctx context.Context, id, fileID, where string) (ItemFilmFile, error) {
	var film ItemFilmFile
	err := s.pool.QueryRow(ctx, `SELECT f.blob_path, f.film_display, COALESCE(f.thumbnail_key,'')
		FROM file_links l JOIN files f ON f.id=l.file_id
		WHERE l.file_id=$2 AND l.opens AND l.shown AND `+liveFilmSQL+` AND `+fileOwnerLiveSQL+` AND `+where+` LIMIT 1`, id, fileID).
		Scan(&film.Path, &film.Display, &film.ThumbnailKey)
	if isNoRows(err) {
		return ItemFilmFile{}, ErrNotFound
	}
	return film, err
}

// MaterialFilm is a film material materialID shows, for a reader the caller
// checked may open it: a note's quizzes and sets show theirs too, while the
// note's own content still names them (Epo 2026-12-18, "Tighten embedded sets").
func (s *Store) MaterialFilm(ctx context.Context, materialID, fileID string) (ItemFilmFile, error) {
	return s.itemFilm(ctx, materialID, fileID, `EXISTS (SELECT 1 FROM materials m LEFT JOIN materials p ON p.id=m.parent_material_id
		WHERE m.id=l.material_id AND m.trashed_at IS NULL AND $1 IN (m.id, p.id)
			AND (m.parent_material_id IS NULL OR p.trashed_at IS NULL AND strpos(p.content::text, m.id)>0))`)
}

// AssignmentFilm is a film of a graded quiz's questions, for its staff and
// for a member who started it.
func (s *Store) AssignmentFilm(ctx context.Context, userID, assignmentID, fileID string) (ItemFilmFile, error) {
	if ok, err := s.playsAssignmentFilms(ctx, s.pool, userID, assignmentID); err != nil || !ok {
		if err == nil {
			err = ErrNotFound
		}
		return ItemFilmFile{}, err
	}
	return s.itemFilm(ctx, assignmentID, fileID, `l.assignment_id=$1`)
}

// playsAssignmentFilms admits an assignment's staff, and whoever holds an
// attempt at it while they reach the class: never a member before Start.
func (s *Store) playsAssignmentFilms(ctx context.Context, q queryer, userID, assignmentID string) (bool, error) {
	wsID, err := assignmentWorkspace(ctx, q, assignmentID)
	if err != nil {
		return false, err
	}
	staff, err := s.assignmentStaff(ctx, q, userID, wsID)
	if err != nil || staff {
		return staff, err
	}
	var started bool
	err = q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM attempts WHERE assignment_id=$1 AND user_id=$2)`, assignmentID, userID).Scan(&started)
	return started, err
}

// playsFilm is whether userID plays film fileID in an item, wherever it is:
// what they play, their copies take (Epo 2026-12-22, FC-M1).
func (s *Store) playsFilm(ctx context.Context, q queryer, userID, fileID string) (bool, error) {
	rows, err := q.Query(ctx, `SELECT COALESCE(l.material_id,''), COALESCE(l.assignment_id,'')
		FROM file_links l JOIN files f ON f.id=l.file_id
		WHERE l.file_id=$1 AND l.opens AND l.shown AND `+fileOwnerLiveSQL, fileID)
	if err != nil {
		return false, err
	}
	type item struct{ material, assignment string }
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (item, error) {
		var out item
		return out, row.Scan(&out.material, &out.assignment)
	})
	if err != nil {
		return false, err
	}
	var materials []string
	for _, i := range items {
		if i.material != "" {
			materials = append(materials, i.material)
			continue
		}
		if plays, err := s.playsAssignmentFilms(ctx, q, userID, i.assignment); plays || err != nil && !errors.Is(err, ErrNotFound) {
			return plays, err
		}
	}
	roles, err := materialRoles(ctx, q, userID, materials)
	return len(roles) > 0, err
}

// CanLinkFilms checks a set of distinct IDs for an already authorized
// agent write to material materialID ("" for a new one): films ready to play
// that user manages, wherever they are, or that the material's links open.
func (s *Store) CanLinkFilms(ctx context.Context, user, materialID string, ids []string) (bool, error) {
	var n int
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM files f WHERE f.id=ANY($1) AND `+liveFilmSQL+`
		AND f.bank_question_id IS NULL AND (`+managesFilmSQL("$2")+` OR EXISTS (
			SELECT 1 FROM file_links l WHERE l.file_id=f.id AND l.material_id=$3 AND l.opens AND l.shown))`, ids, user, materialID).Scan(&n)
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

// FilmUse is where films are shown: the items the asker edits, and how many
// others there are, whose names are not theirs to read.
type FilmUse struct {
	Items  []FilmUseItem
	Others int
}

// FilmUseItem is an item that shows a film: a note (for its quizzes and sets
// too), a quiz, a set, a canvas or a graded quiz.
type FilmUseItem struct {
	ID    string `json:"id"`
	Title string `json:"title"`
}

// FilmsShownIn is where the films among fileIDs and, for one not "", in
// workspaceID are shown, for the warning before they go (Epo 2026-12-24, "warn
// for any item"): only films userID manages, never the items that go with that
// workspace, nor another's item whose link opens nothing.
func (s *Store) FilmsShownIn(ctx context.Context, userID string, fileIDs []string, workspaceID string) (FilmUse, error) {
	rows, err := s.pool.Query(ctx, `SELECT COALESCE(a.title, p.title, m.title), COALESCE(a.id, p.id, m.id), a.id IS NOT NULL,
			COALESCE(a.workspace_id, ''), bool_or(l.opens)
		FROM file_links l JOIN files f ON f.id=l.file_id
		LEFT JOIN materials m ON m.id=l.material_id
		LEFT JOIN materials p ON p.id=m.parent_material_id
		LEFT JOIN assignments a ON a.id=COALESCE(l.assignment_id, m.assignment_id)
		WHERE l.shown AND (f.id=ANY($2) OR f.workspace_id=$3) AND `+managesFilmSQL("$1")+`
			AND (a.id IS NOT NULL OR m.trashed_at IS NULL AND (p.id IS NULL OR p.trashed_at IS NULL AND strpos(p.content::text, m.id)>0))
			AND ($3='' OR COALESCE(a.workspace_id, m.workspace_id, m.canvas_workspace_id) IS DISTINCT FROM $3)
		GROUP BY 1, 2, 3, 4 ORDER BY 1, 2`, userID, fileIDs, workspaceID)
	if err != nil {
		return FilmUse{}, err
	}
	type use struct {
		FilmUseItem
		assignment  bool
		workspaceID string
		opens       bool
	}
	uses, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (use, error) {
		var u use
		return u, row.Scan(&u.Title, &u.ID, &u.assignment, &u.workspaceID, &u.opens)
	})
	if err != nil {
		return FilmUse{}, err
	}
	var materials []string
	for _, u := range uses {
		if !u.assignment {
			materials = append(materials, u.ID)
		}
	}
	roles, err := materialRoles(ctx, s.pool, userID, materials)
	if err != nil {
		return FilmUse{}, err
	}
	out := FilmUse{Items: []FilmUseItem{}}
	for _, u := range uses {
		edits := RoleCanEdit(roles[u.ID])
		if u.assignment {
			if edits, err = s.assignmentStaff(ctx, s.pool, userID, u.workspaceID); err != nil && !errors.Is(err, ErrNotFound) {
				return FilmUse{}, err
			}
		}
		if edits {
			out.Items = append(out.Items, u.FilmUseItem)
		} else if u.opens {
			out.Others++
		}
	}
	return out, nil
}
