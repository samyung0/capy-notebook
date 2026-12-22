package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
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

// linkQuestionFilms points each film of q's content at link's answer, dropping
// it on "", and is false when that emptied a part, as RewriteAssetIDs is.
func linkQuestionFilms(q map[string]any, link func(fileID string) string) bool {
	held := func(raw any) int {
		part, _ := raw.(map[string]any)
		blocks, _ := part["blocks"].([]any)
		return len(blocks)
	}
	parts, _ := q["parts"].([]any)
	had := make([]int, len(parts))
	for i, part := range parts {
		had[i] = held(part)
	}
	materialdoc.QuestionFilms(q, link)
	for i, part := range parts {
		if had[i] > 0 && held(part) == 0 {
			return false
		}
	}
	return true
}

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
// upload's error, and a bank copy leaves it out, naming the cap (Epo
// 2026-12-23, "Leave out, tell them"). A copied question this leaves with an
// empty part is EmptiedQuestionsError. Rows the question no longer links are
// deleted.
func (s *Store) adoptBankFilmsTx(ctx context.Context, tx pgx.Tx, actorID, questionID string, question map[string]any, from bankAssetSource) (dropped []DroppedAsset, thumbnails []ThumbnailCopy, err error) {
	ids := questionFilmIDs(question)
	links := map[string]string{}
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
		over := map[string]int64{}
		for _, f := range films {
			if f.bankQuestionID == questionID {
				continue
			}
			reads := f.bankQuestionID == from.from
			if from.from == "" {
				if reads, err = s.filmReadableTx(ctx, tx, actorID, f.linkedFilm, roles); err != nil {
					return nil, nil, err
				}
			}
			switch fileCap := from.limits.FileBytes(f.name); {
			case !reads:
			case held[f.blob] != "":
				links[f.id] = held[f.blob]
			case f.size > fileCap && from.from != "" && !from.strict:
				over[f.id] = fileCap
			default:
				links[f.id] = uid("f")
				held[f.blob] = links[f.id]
				copied = append(copied, f.id)
			}
		}
		for _, id := range ids {
			if links[id] == "" {
				dropped = append(dropped, DroppedAsset{QuestionID: questionID, AssetID: id, LimitBytes: over[id]})
			}
		}
		if !linkQuestionFilms(question, func(id string) string { return links[id] }) {
			if from.from != "" {
				return nil, nil, &EmptiedQuestionsError{Dropped: questionLeftOut(question, from.from, dropped)}
			}
			return nil, nil, ErrBankQuestionAssets
		}
	}
	kept := make([]string, 0, len(links))
	for _, id := range links {
		kept = append(kept, id)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM files WHERE bank_question_id=$1 AND NOT (id=ANY($2::text[]))`, questionID, kept); err != nil {
		return nil, nil, err
	}
	thumbnails, err = s.copyFilmsTx(ctx, tx, actorID, "", nil, false, copied, links)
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

// linkedFilm is a film an item links, for who may read it.
type linkedFilm struct {
	id, bankQuestionID, workspaceID, payer string
	hidden                                 bool
}

// filmReadableTx is FileReadRole's rule for a film inside a transaction: a bank
// question's by its bank, one in no workspace by its payer, any other by the
// workspace, hidden from members its editors' alone. roles keeps each
// workspace's answer.
func (s *Store) filmReadableTx(ctx context.Context, tx pgx.Tx, actorID string, f linkedFilm, roles map[string]WorkspaceRole) (bool, error) {
	if f.bankQuestionID != "" {
		_, err := s.bankFilmRole(ctx, tx, actorID, f.id)
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return err == nil, err
	}
	if f.workspaceID == "" {
		return f.payer == actorID, nil
	}
	role, seen := roles[f.workspaceID]
	if !seen {
		var err error
		if _, role, err = workspaceRoles(ctx, tx, actorID, f.workspaceID); err != nil && !errors.Is(err, ErrNotFound) {
			return false, err
		}
		roles[f.workspaceID] = role
	}
	if role == "" || !f.hidden || RoleCanEdit(role) {
		return role != "", nil
	}
	shown, err := hiddenQuizFilms(ctx, tx, actorID, f.workspaceID, []string{f.id})
	return len(shown) > 0, err
}

// hiddenQuizFilms is which of ids, films of workspaceID hidden from its
// members, userID plays through a quiz (Epo 2026-12-23: Files and the quiz are
// two routes, each with its own gate): one a quiz they may open shows, or the
// questions of an assignment they started, or their own submitted copy of
// them, which a republish leaves as it was. It reads the workspace's quizzes
// only when ids name a film. The caller checks they reach the workspace.
func hiddenQuizFilms(ctx context.Context, q interface {
	rowQueryer
	rowsQueryer
}, userID, workspaceID string, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	// Each content is turned to text once, whatever the number of films.
	rows, err := q.Query(ctx, `WITH film AS (SELECT id FROM files WHERE id=ANY($2) AND kind='film'),
		content AS (
			SELECT m.id, m.content AS doc FROM materials m
				WHERE m.workspace_id=$1 AND m.kind='quiz' AND m.trashed_at IS NULL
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
	type quiz struct{ id, content string }
	quizzes, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (quiz, error) {
		var out quiz
		return out, row.Scan(&out.id, &out.content)
	})
	if err != nil {
		return nil, err
	}
	var shown []string
	for _, quiz := range quizzes {
		var films []string
		if quiz.id == "" {
			for _, id := range ids {
				if questionsShowFilm(json.RawMessage(quiz.content), id) {
					films = append(films, id)
				}
			}
		} else if films, err = materialdoc.FilmFileIDs(quiz.content); err != nil {
			// Content today's rules refuse opens for no one.
			continue
		}
		films = slices.DeleteFunc(films, func(id string) bool { return !slices.Contains(ids, id) || slices.Contains(shown, id) })
		if len(films) == 0 {
			continue
		}
		if quiz.id != "" {
			if _, err := materialEffectiveAccess(ctx, q, userID, quiz.id); errors.Is(err, ErrNotFound) {
				continue
			} else if err != nil {
				return nil, err
			}
		}
		shown = append(shown, films...)
	}
	return shown, nil
}

// copyFilmsTx copies the films sources onto new rows links[source] in
// workspaceID ("" for none), hidden from its members or not, charged to actorID
// after the workspace's file count and the storage gate. The caller holds the
// sources (FOR SHARE) and, for a workspace, its locks. A source gone since
// refuses the copy.
func (s *Store) copyFilmsTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID string, topicID *string, hidden bool, sources []string, links map[string]string) ([]ThumbnailCopy, error) {
	if len(sources) == 0 {
		return nil, nil
	}
	films, err := snapshotCloneFilesTx(ctx, tx, `f.id=ANY($1) ORDER BY f.added_at, f.id`, sources)
	if err != nil {
		return nil, err
	}
	if len(films) != len(sources) {
		return nil, ErrBankQuestionAssets
	}
	limits, err := s.planLimitsTx(ctx, tx, actorID)
	if err != nil {
		return nil, err
	}
	var bytes int64
	for _, f := range films {
		if fileCap := limits.FileBytes(f.name); f.sizeBytes > fileCap {
			return nil, &FileTooLargeError{LimitBytes: fileCap, Text: sourceupload.IsTextFile(f.name), Name: f.name}
		}
		bytes += f.sizeBytes + f.sourceBytes + int64(f.thumbnailBytes)
	}
	if err := lockCloneBlobPathsTx(ctx, tx, cloneFileBlobPaths(films)); err != nil {
		return nil, err
	}
	if workspaceID != "" {
		if err := s.gateWorkspaceFileTotalTx(ctx, tx, workspaceID, len(films)); err != nil {
			return nil, err
		}
	}
	if err := s.gateStorageTx(ctx, tx, actorID, bytes); err != nil {
		return nil, err
	}
	var thumbnails []ThumbnailCopy
	for _, f := range films {
		f.hidden = hidden
		thumbnail, err := insertCloneFileTx(ctx, tx, f, links[f.id], workspaceID, actorID, topicID, f.name, time.Now().UnixMicro())
		if err != nil {
			return nil, err
		}
		if thumbnail != nil {
			thumbnails = append(thumbnails, *thumbnail)
		}
	}
	return thumbnails, nil
}

// planBankFilms decides what each film of the picked bank questions becomes in
// a quiz of workspaceID, or of actorID's outside workspaces (Epo 2026-12-22,
// "Use the one there"): the same stored film already there is linked, hidden
// from members or not, since they play it through the quiz (hiddenQuizFilms);
// any other gets one copy, whichever questions show it. owners is each film's
// bank question, links what it becomes and copies the ones to make; over is
// each film left out for actorID's per-file cap, with that cap (Epo
// 2026-12-23). copyQuizFilmsTx makes them.
func (s *Store) planBankFilms(ctx context.Context, actorID, workspaceID string, ids []string) (owners, links map[string]string, copies []string, over map[string]int64, err error) {
	owners, links, over = map[string]string{}, map[string]string{}, map[string]int64{}
	if len(ids) == 0 {
		return owners, links, nil, over, nil
	}
	limits, err := s.PayerPlanLimits(ctx, actorID)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	place, at := quizFilmPlace(actorID, workspaceID)
	rows, err := s.pool.Query(ctx, `SELECT b.id, b.bank_question_id, b.blob_path, b.name, b.size_bytes, COALESCE((
			SELECT f.id FROM files f WHERE f.blob_path=b.blob_path AND `+place+` AND `+liveFilmSQL+`
			ORDER BY f.added_at, f.id LIMIT 1), '')
		FROM files b WHERE b.id=ANY($1) AND b.bank_question_id IS NOT NULL ORDER BY b.added_at, b.id`, ids, at)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	defer rows.Close()
	byBlob := map[string]string{}
	for rows.Next() {
		var id, owner, blob, name, there string
		var size int64
		if err := rows.Scan(&id, &owner, &blob, &name, &size, &there); err != nil {
			return nil, nil, nil, nil, err
		}
		owners[id] = owner
		if there == "" {
			there = byBlob[blob]
		}
		if fileCap := limits.FileBytes(name); there == "" && size > fileCap {
			over[id] = fileCap
			continue
		}
		if there == "" {
			there = uid("f")
			copies = append(copies, id)
		}
		byBlob[blob], links[id] = there, there
	}
	return owners, links, copies, over, rows.Err()
}

// quizFilmPlace is where a quiz's films sit, over a files row f with $2 as at:
// its workspace, or for one outside workspaces its owner's own files.
func quizFilmPlace(actorID, workspaceID string) (place, at string) {
	if workspaceID == "" {
		return `f.workspace_id IS NULL AND f.user_id=$2 AND f.bank_question_id IS NULL`, actorID
	}
	return `f.workspace_id=$2`, workspaceID
}

// copyQuizFilmsTx makes the workspace files planBankFilms promised the quiz, in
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
		place, at := quizFilmPlace(actorID, workspaceID)
		var live int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM files f WHERE f.id=ANY($1) AND `+place+` AND `+liveFilmSQL,
			there, at).Scan(&live); err != nil {
			return nil, err
		}
		if live != len(there) {
			return nil, ErrBankQuestionAssets
		}
	}
	return s.copyFilmsTx(ctx, tx, actorID, workspaceID, topicID, hidden, picked.films, picked.filmLinks)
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
