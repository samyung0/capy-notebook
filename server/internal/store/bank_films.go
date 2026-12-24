package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// Films in question banks (Epo 2026-12-22, "Copy owned by the question"): each
// film a bank question links is a files row of its own (bank_question_id) on
// the same stored film. It is a file by its row, player and charge, and a bank
// picture by its rules: a bank write copies the films the caller reads, a
// write that no longer names one deletes it, and a quiz takes a workspace file
// of it.

// liveFilmSQL is a film f that can play: ready, untrashed, with its bytes.
const liveFilmSQL = `f.kind='film' AND f.status='ready' AND f.trashed_at IS NULL
	AND f.submission_position IS NULL AND COALESCE(f.blob_path,'') <> ''`

func questionFilmIDs(q map[string]any) []string {
	var ids []string
	materialdoc.QuestionFilms(q, func(id string) string {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
		return id
	})
	return ids
}

// bankFilmRole is what a bank question's film is to userID: a viewer's file to
// whoever reads the bank, its payer included, and not found to anyone else.
// Nobody edits, moves or trashes it as a file; the question's editors do.
func (s *Store) bankFilmRole(ctx context.Context, q rowQueryer, userID, fileID string) (WorkspaceRole, error) {
	var bankID string
	err := q.QueryRow(ctx, `SELECT q.bank_id FROM files f JOIN item_bank_questions q ON q.id=f.bank_question_id
		WHERE f.id=$1`, fileID).Scan(&bankID)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if _, err := s.itemBankRole(ctx, q, userID, bankID, BankViewer, bankNoLock); err != nil {
		return "", err
	}
	return RoleViewer, nil
}

// EditsBankFilm is whether userID may write the bank question holding film
// fileID, and so draw its still; false for any other file.
func (s *Store) EditsBankFilm(ctx context.Context, userID, fileID string) (bool, error) {
	var bankID string
	err := s.pool.QueryRow(ctx, `SELECT q.bank_id FROM files f JOIN item_bank_questions q ON q.id=f.bank_question_id
		WHERE f.id=$1`, fileID).Scan(&bankID)
	if isNoRows(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, err = s.itemBankRole(ctx, s.pool, userID, bankID, BankEditor, bankNoLock)
	if errors.Is(err, ErrNotFound) || errors.Is(err, ErrForbidden) {
		return false, nil
	}
	return err == nil, err
}

// adoptBankFilmsTx makes the films question links the bank question's own: its
// own keeps its row, and so does another file of a film it holds (Epo
// 2026-12-23, "Charge a film once"); another the caller reads (from's own, in
// a bank copy) is copied once onto a new row, charged to the caller after the
// storage gate; a film gone or not theirs to read is dropped and answered. A
// film past the caller's per-file cap refuses a save and a move with the
// upload's error, and a bank copy or Add to bank (from.leaveOut) leaves it out,
// naming it and the cap (Epo 2026-12-23, "Leave out, tell them"); an added
// question it would empty is refused with the save's error. A copied question left with an empty
// part, by this or already by its pictures (whole false), is
// EmptiedQuestionsError, naming the pictures it lost and every film gone or
// over the cap (Epo 2026-12-23, "Give both reasons"). Rows the question no
// longer links are deleted.
func (s *Store) adoptBankFilmsTx(ctx context.Context, tx pgx.Tx, actorID, questionID string, question map[string]any, from bankAssetSource, pictures []DroppedAsset, whole bool) (dropped []DroppedAsset, thumbnails []ThumbnailCopy, err error) {
	ids := questionFilmIDs(question)
	links := map[string]string{}
	over := map[string]DroppedAsset{}
	var copied []string
	if len(ids) > 0 {
		// Share-locked as adoptBankAssetsTx locks its pictures.
		rows, err := tx.Query(ctx, `SELECT f.id, COALESCE(f.bank_question_id,''), COALESCE(f.workspace_id,''), f.user_id, f.hidden,
				f.name, f.size_bytes, f.blob_path
			FROM files f WHERE (f.id=ANY($1) OR f.bank_question_id=$2) AND `+liveFilmSQL+` ORDER BY f.id FOR SHARE`, ids, questionID)
		if err != nil {
			return nil, nil, err
		}
		type film struct {
			linkedFilm
			name, blob string
			size       int64
		}
		films, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (film, error) {
			var f film
			return f, row.Scan(&f.id, &f.bankQuestionID, &f.workspaceID, &f.payer, &f.hidden, &f.name, &f.size, &f.blob)
		})
		if err != nil {
			return nil, nil, err
		}
		// The row each stored film has, or gets, in the question; of two it
		// has, one it still names.
		held := map[string]string{}
		for _, f := range films {
			if f.bankQuestionID != questionID {
				continue
			}
			named := slices.Contains(ids, f.id)
			if named {
				links[f.id] = f.id
			}
			if named || held[f.blob] == "" {
				held[f.blob] = f.id
			}
		}
		roles := map[string]WorkspaceRole{}
		for _, f := range films {
			if f.bankQuestionID == questionID {
				continue
			}
			reads := f.bankQuestionID == from.from
			if from.from == "" {
				if reads, err = s.filmReadable(ctx, tx, actorID, f.linkedFilm, roles); err != nil {
					return nil, nil, err
				}
			}
			if fileCap := from.limits.FileBytes(f.name); reads && held[f.blob] == "" && f.size > fileCap {
				over[f.id] = DroppedAsset{LimitBytes: fileCap, Name: f.name}
			}
			_, large := over[f.id]
			switch {
			case !reads:
			case held[f.blob] != "":
				links[f.id] = held[f.blob]
			case large && (from.leaveOut || from.from != "" && !from.strict):
			default:
				links[f.id] = uid("f")
				held[f.blob] = links[f.id]
				copied = append(copied, f.id)
			}
		}
		for _, id := range ids {
			if links[id] == "" {
				lost := over[id]
				lost.QuestionID, lost.AssetID = questionID, id
				dropped = append(dropped, lost)
			}
		}
		whole = materialdoc.LinkQuestionFilms(question, func(id string) string { return links[id] }) && whole
	}
	if !whole {
		if from.from == "" {
			for _, large := range over {
				return nil, nil, &FileTooLargeError{LimitBytes: large.LimitBytes, Name: large.Name}
			}
			return nil, nil, ErrBankQuestionAssets
		}
		lost := append(slices.Clone(pictures), dropped...)
		for _, id := range ids {
			// A move links it, for copyFilmsTx to refuse.
			if large, ok := over[id]; ok && links[id] != "" {
				large.AssetID = id
				lost = append(lost, large)
			}
		}
		return nil, nil, &EmptiedQuestionsError{Dropped: questionLeftOut(from.from, from.number, lost)}
	}
	kept := make([]string, 0, len(links))
	for _, id := range links {
		kept = append(kept, id)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM files WHERE bank_question_id=$1 AND NOT (id=ANY($2::text[]))`, questionID, kept); err != nil {
		return nil, nil, err
	}
	thumbnails, err = s.copyFilmsTx(ctx, tx, filmCopies{actorID: actorID, sources: copied, links: links, ungated: from.strict})
	if err != nil || len(copied) == 0 {
		return dropped, thumbnails, err
	}
	made := make([]string, len(copied))
	for i, id := range copied {
		made[i] = links[id]
	}
	_, err = tx.Exec(ctx, `UPDATE files SET bank_question_id=$1 WHERE id=ANY($2)`, questionID, made)
	return dropped, thumbnails, err
}

// hiddenShownFilms is which of ids, films of workspaceID hidden from its
// members, userID plays through an item (Epo 2026-12-23: Files and the item are
// two routes, each with its own gate): one a note, set or quiz they may open
// shows, or the questions of an assignment they started, or their own submitted
// copy of them, which a republish leaves as it was. It reads the workspace's
// items only when ids name a film. The caller checks they reach the workspace.
func hiddenShownFilms(ctx context.Context, q queryer, userID, workspaceID string, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	// Each content is turned to text once, whatever the number of films.
	rows, err := q.Query(ctx, `WITH film AS (SELECT id FROM files WHERE id=ANY($2) AND kind='film'),
		content AS (
			SELECT m.id, m.content AS doc FROM materials m
				WHERE m.workspace_id=$1 AND m.kind IN ('note','quiz','flashcards') AND m.trashed_at IS NULL
			UNION ALL
			SELECT '', a.questions FROM assignments a
				WHERE a.workspace_id=$1 AND EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=a.id AND t.user_id=$3)
			UNION ALL
			SELECT '', t.questions FROM attempts t JOIN assignments a ON a.id=t.assignment_id
				WHERE a.workspace_id=$1 AND t.user_id=$3 AND t.submitted_at IS NOT NULL)
		SELECT c.id, body.text FROM content c CROSS JOIN LATERAL (SELECT c.doc::text AS text OFFSET 0) body
			WHERE EXISTS (SELECT 1 FROM film) AND strpos(body.text, '"fileId"')>0
				AND EXISTS (SELECT 1 FROM film WHERE strpos(body.text, film.id)>0)`,
		workspaceID, ids, userID)
	if err != nil {
		return nil, err
	}
	type item struct{ id, content string }
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (item, error) {
		var out item
		return out, row.Scan(&out.id, &out.content)
	})
	if err != nil {
		return nil, err
	}
	var shown []string
	for _, m := range items {
		var films []string
		if m.id == "" {
			for _, id := range ids {
				if questionsShowFilm(json.RawMessage(m.content), id) {
					films = append(films, id)
				}
			}
		} else if films, err = materialdoc.FilmFileIDs(m.content); err != nil {
			// Content today's rules refuse opens for no one.
			continue
		}
		films = slices.DeleteFunc(films, func(id string) bool { return !slices.Contains(ids, id) || slices.Contains(shown, id) })
		if len(films) == 0 {
			continue
		}
		if m.id != "" {
			if _, err := materialEffectiveAccess(ctx, q, userID, m.id); errors.Is(err, ErrNotFound) {
				continue
			} else if err != nil {
				return nil, err
			}
		}
		shown = append(shown, films...)
	}
	return shown, nil
}

// copyQuizFilmsTx makes the workspace files planFilms promised the quiz, in
// its topic, hidden from members while the quiz is (Epo 2026-12-23), and holds
// the ones already there it links: one trashed or moved away since refuses the
// write, to be tried again (BF-L1). Call it after the material's locks, as
// copyQuizAssetsTx.
func (s *Store) copyQuizFilmsTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID string, topicID *string, hidden bool, picked quizCopies) ([]ThumbnailCopy, error) {
	made := map[string]bool{}
	for _, source := range picked.films {
		made[picked.filmLinks[source]] = true
	}
	var there []string
	for _, id := range picked.filmLinks {
		if !made[id] && !slices.Contains(there, id) {
			there = append(there, id)
		}
	}
	// Held as copyQuizAssetsTx holds its pictures.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM files WHERE id=ANY($1) ORDER BY id FOR SHARE`,
		append(slices.Clone(there), picked.films...)); err != nil {
		return nil, err
	}
	if len(there) > 0 {
		place, at := filmTarget{workspaceID: workspaceID, ownerID: actorID}.place()
		var live int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM files f WHERE f.id=ANY($1) AND `+place+` AND `+liveFilmSQL,
			there, at).Scan(&live); err != nil {
			return nil, err
		}
		if live != len(there) {
			return nil, ErrBankQuestionAssets
		}
	}
	return s.copyFilmsTx(ctx, tx, filmCopies{
		actorID: actorID, workspaceID: workspaceID, topicID: topicID, hidden: &hidden,
		sources: picked.films, links: picked.filmLinks,
	})
}

// DiscardFilmCopies deletes film copies the caller just made for a refused
// insert, releasing their charge, but for one an item links by now (another
// quiz took the same bank question, BF-L2).
func (s *Store) DiscardFilmCopies(ctx context.Context, actorID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockStorageRowTx(ctx, tx, actorID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM files f WHERE f.id=ANY($1) AND f.user_id=$2 AND f.kind='film'
			AND NOT EXISTS (SELECT 1 FROM materials m WHERE m.workspace_id IS NOT DISTINCT FROM f.workspace_id
				AND strpos(m.content::text, f.id)>0)`, ids, actorID)
		return err
	})
}
