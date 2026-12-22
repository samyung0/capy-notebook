package store

import (
	"context"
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

// adoptBankFilmsTx makes the films question links the bank question's own: its
// own keeps its row; another the caller reads (from's own, in a bank copy) is
// copied once onto a new row, charged to the caller after the storage gate; a
// film gone or not theirs to read is dropped and answered. A film past the
// caller's per-file cap refuses the write with the upload's error, as a single
// clone's does. Rows the question no longer links are deleted.
func (s *Store) adoptBankFilmsTx(ctx context.Context, tx pgx.Tx, actorID, questionID string, question map[string]any, from bankAssetSource) (dropped []string, thumbnails []ThumbnailCopy, err error) {
	ids := questionFilmIDs(question)
	links := map[string]string{}
	var copied []string
	if len(ids) > 0 {
		// Share-locked as adoptBankAssetsTx locks its pictures.
		rows, err := tx.Query(ctx, `SELECT f.id, COALESCE(f.bank_question_id,''), COALESCE(f.workspace_id,''), f.user_id, f.hidden
			FROM files f WHERE f.id=ANY($1) AND `+liveFilmSQL+` ORDER BY f.id FOR SHARE`, ids)
		if err != nil {
			return nil, nil, err
		}
		films, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (linkedFilm, error) {
			var f linkedFilm
			return f, row.Scan(&f.id, &f.bankQuestionID, &f.workspaceID, &f.payer, &f.hidden)
		})
		if err != nil {
			return nil, nil, err
		}
		roles := map[string]WorkspaceRole{}
		for _, f := range films {
			if f.bankQuestionID == questionID {
				links[f.id] = f.id
				continue
			}
			reads := f.bankQuestionID == from.from
			if from.from == "" {
				if reads, err = s.filmReadableTx(ctx, tx, actorID, f, roles); err != nil {
					return nil, nil, err
				}
			}
			if reads {
				links[f.id] = uid("f")
				copied = append(copied, f.id)
			}
		}
		for _, id := range ids {
			if links[id] == "" {
				dropped = append(dropped, id)
			}
		}
		if !linkQuestionFilms(question, func(id string) string { return links[id] }) {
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
	thumbnails, err = s.copyFilmsTx(ctx, tx, actorID, "", nil, copied, links)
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
	return role != "" && (!f.hidden || RoleCanEdit(role)), nil
}

// copyFilmsTx copies the films sources onto new rows links[source] in
// workspaceID ("" for none), charged to actorID after the workspace's file
// count and the storage gate. The caller holds the sources (FOR SHARE) and,
// for a workspace, its locks. A source gone since refuses the copy.
func (s *Store) copyFilmsTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID string, topicID *string, sources []string, links map[string]string) ([]ThumbnailCopy, error) {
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
			return nil, &FileTooLargeError{LimitBytes: fileCap, Text: sourceupload.IsTextFile(f.name)}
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
// "Use the one there"): the same stored film already there, one members see,
// is linked; any other gets one copy, whichever questions show it. owners is
// each film's bank question, links what the quiz names, and copies the sources
// copyQuizFilmsTx copies.
func (s *Store) planBankFilms(ctx context.Context, actorID, workspaceID string, ids []string) (owners, links map[string]string, copies []string, err error) {
	owners, links = map[string]string{}, map[string]string{}
	if len(ids) == 0 {
		return owners, links, nil, nil
	}
	place, at := `f.workspace_id=$2`, workspaceID
	if workspaceID == "" {
		place, at = `f.workspace_id IS NULL AND f.user_id=$2 AND f.bank_question_id IS NULL`, actorID
	}
	rows, err := s.pool.Query(ctx, `SELECT b.id, b.bank_question_id, b.blob_path, COALESCE((
			SELECT f.id FROM files f WHERE f.blob_path=b.blob_path AND `+place+` AND NOT f.hidden AND `+liveFilmSQL+`
			ORDER BY f.added_at, f.id LIMIT 1), '')
		FROM files b WHERE b.id=ANY($1) AND b.bank_question_id IS NOT NULL ORDER BY b.added_at, b.id`, ids, at)
	if err != nil {
		return nil, nil, nil, err
	}
	defer rows.Close()
	byBlob := map[string]string{}
	for rows.Next() {
		var id, owner, blob, there string
		if err := rows.Scan(&id, &owner, &blob, &there); err != nil {
			return nil, nil, nil, err
		}
		if there == "" {
			there = byBlob[blob]
		}
		if there == "" {
			there = uid("f")
			copies = append(copies, id)
		}
		byBlob[blob], owners[id], links[id] = there, owner, there
	}
	return owners, links, copies, rows.Err()
}

// copyQuizFilmsTx makes the workspace files planBankFilms promised the quiz, in
// its topic. Call it after the material's locks, as copyQuizAssetsTx.
func (s *Store) copyQuizFilmsTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID string, topicID *string, picked quizCopies) ([]ThumbnailCopy, error) {
	if len(picked.films) == 0 {
		return nil, nil
	}
	// Held as copyQuizAssetsTx holds its pictures.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM files WHERE id=ANY($1) ORDER BY id FOR SHARE`, picked.films); err != nil {
		return nil, err
	}
	return s.copyFilmsTx(ctx, tx, actorID, workspaceID, topicID, picked.films, picked.filmLinks)
}

// DiscardFilmCopies deletes film copies the caller just made that nothing came
// to link (a refused insert), releasing their charge.
func (s *Store) DiscardFilmCopies(ctx context.Context, actorID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockStorageRowTx(ctx, tx, actorID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM files WHERE id=ANY($1) AND user_id=$2 AND kind='film'`, ids, actorID)
		return err
	})
}
