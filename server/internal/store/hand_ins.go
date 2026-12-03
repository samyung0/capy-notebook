package store

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
)

// Hand-ins: an unmarked assignment's work handed in as files (Epo 2026-11-08,
// mocks S3 and T2). When the owner allows uploads, a member adds files, as
// their own standalone uploads linked by files.hand_in_assignment_id, and Hand
// in ticks the assignment (assignment_done). Nothing reads them; staff open
// them from the Members tab. Hand in is final and the files stay as handed in
// (Epo 2026-11-25) unless staff delete them all (Submission files, Epo
// 2026-12-02), billed to the assignment's maker once it is
// billed (Epo 2026-12-01, migration 0202); files never handed in are removed a
// day after it closes (SweepAssignmentBills).

// ErrHandInClosed: the member's hand-in takes no more changes (handed in, or
// the assignment closed or taking no files).
var ErrHandInClosed = errors.New("this assignment no longer takes your files")

// ErrHandInFinal: work handed in is not taken back (Epo 2026-11-25).
var ErrHandInFinal = errors.New("work you submitted can't be taken back")

// lockHandInTx takes the assignment's workspace first, then the assignment
// shared, as submitting does (a hand-in bills itself once the assignment is
// billed), and returns the workspace with whether the assignment takes files.
func lockHandInTx(ctx context.Context, tx pgx.Tx, assignmentID string) (wsID string, uploads bool, err error) {
	err = tx.QueryRow(ctx, `SELECT workspace_id, kind='unmarked' AND allow_uploads FROM assignments WHERE id=$1`, assignmentID).
		Scan(&wsID, &uploads)
	if isNoRows(err) {
		return "", false, ErrNotFound
	}
	if err != nil {
		return "", false, err
	}
	if err := lockWorkspaceKeyShareTx(ctx, tx, wsID); err != nil {
		return "", false, err
	}
	return wsID, uploads, shareAssignmentTx(ctx, tx, assignmentID)
}

// openHandInTx checks that userID's hand-in on the assignment takes changes:
// published to them, taking files, not closed, and not handed in. It holds the
// hand-in so uploads and Hand in run one at a time; account locks go before it.
func (s *Store) openHandInTx(ctx context.Context, tx pgx.Tx, assignmentID, userID string) error {
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
		"hand-in:"+assignmentID+":"+userID); err != nil {
		return err
	}
	var wsID string
	var draft, uploads, closed, handedIn bool
	err := tx.QueryRow(ctx, `SELECT workspace_id, draft, kind='unmarked' AND allow_uploads,
			closed_at IS NOT NULL OR (no_late AND due_at <= now()),
			EXISTS (SELECT 1 FROM assignment_done d WHERE d.assignment_id=a.id AND d.user_id=$2)
		FROM assignments a WHERE id=$1`, assignmentID, userID).Scan(&wsID, &draft, &uploads, &closed, &handedIn)
	if isNoRows(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if _, err := s.assignmentStaff(ctx, tx, userID, wsID); err != nil {
		return err
	}
	assigned, err := assignedTx(ctx, tx, assignmentID, userID)
	if err != nil {
		return err
	}
	if draft || !assigned {
		return ErrNotFound
	}
	// Past its due date it still takes work, shown as Late (T2), unless NoLate
	// closed it there; closing by hand ends it too.
	if !uploads || closed || handedIn {
		return ErrHandInClosed
	}
	return nil
}

// checkHandInUploadTx admits size more bytes into userID's open hand-in, within
// the submission bounds across its files and pending uploads.
func (s *Store) checkHandInUploadTx(ctx context.Context, tx pgx.Tx, assignmentID, userID string, size int64) error {
	if err := s.openHandInTx(ctx, tx, assignmentID, userID); err != nil {
		return err
	}
	var files int
	var bytes int64
	if err := tx.QueryRow(ctx, `SELECT count(*), COALESCE(sum(b), 0) FROM (
			SELECT size_bytes AS b FROM files WHERE hand_in_assignment_id=$1 AND user_id=$2
			UNION ALL
			SELECT declared_size FROM upload_sessions WHERE hand_in_assignment_id=$1 AND user_id=$2
				AND status='pending' AND expires_at > now()
		) held`, assignmentID, userID).Scan(&files, &bytes); err != nil {
		return err
	}
	return submissionRoom(files, bytes, size)
}

// AssertHandInUpload is an upload create's check of checkHandInUploadTx, with
// the account's lifecycle and no storage quota.
func (s *Store) AssertHandInUpload(ctx context.Context, assignmentID, userID string, size int64) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if _, _, err := lockHandInTx(ctx, tx, assignmentID); err != nil {
			return err
		}
		if err := s.admitAccountTx(ctx, tx, userID); err != nil {
			return err
		}
		return s.checkHandInUploadTx(ctx, tx, assignmentID, userID, size)
	})
}

// RemoveHandInFile deletes a file from the member's open hand-in, before Hand
// in. Its blob goes as any deleted file's does (the files triggers).
func (s *Store) RemoveHandInFile(ctx context.Context, userID, assignmentID, fileID string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if _, _, err := lockHandInTx(ctx, tx, assignmentID); err != nil {
			return err
		}
		if err := s.openHandInTx(ctx, tx, assignmentID, userID); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM files WHERE id=$1 AND hand_in_assignment_id=$2 AND user_id=$3`,
			fileID, assignmentID, userID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return nil
	})
}

// setHandedInTx is Hand in on an assignment that takes files: only while it
// is open and with a file. There is no Undo.
func (s *Store) setHandedInTx(ctx context.Context, tx pgx.Tx, assignmentID, userID string, done bool) error {
	if !done {
		return ErrHandInFinal
	}
	if err := s.openHandInTx(ctx, tx, assignmentID, userID); err != nil {
		return err
	}
	var files int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM files WHERE hand_in_assignment_id=$1 AND user_id=$2`,
		assignmentID, userID).Scan(&files); err != nil {
		return err
	}
	if files == 0 {
		return assignmentInput("add your work before submitting it")
	}
	return nil
}

// handInFiles are the hand-in files of userIDs on an assignment, in order, by
// member.
func handInFiles(ctx context.Context, q rowsQueryer, assignmentIDs, userIDs []string) (map[[2]string][]PaperFile, error) {
	rows, err := q.Query(ctx, `SELECT f.hand_in_assignment_id, f.user_id, f.id, f.name, f.kind, f.size_bytes, f.status, f.revision, `+paperFileMarkedSQL+` FROM files f
		WHERE f.hand_in_assignment_id = ANY($1) AND f.user_id = ANY($2) AND f.trashed_at IS NULL
		ORDER BY f.submission_position, f.id`, assignmentIDs, userIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[[2]string][]PaperFile{}
	for rows.Next() {
		var assignment, user string
		var f PaperFile
		if err := rows.Scan(&assignment, &user, &f.ID, &f.Name, &f.Kind, &f.SizeBytes, &f.Status, &f.Revision, &f.Marked); err != nil {
			return nil, err
		}
		key := [2]string{assignment, user}
		out[key] = append(out[key], f)
	}
	return out, rows.Err()
}

// HandInFileBlob is a hand-in file's stored object, and a .docx's marked
// copy (to its member once its marks show), for its member, or for staff of
// the class once it is handed in;
// anyone else gets ErrNotFound.
func (s *Store) HandInFileBlob(ctx context.Context, userID, assignmentID, fileID string) (SubmissionBlob, error) {
	var owner, wsID string
	var handedIn bool
	var blob SubmissionBlob
	var shown bool
	// No attempt for a hand-in: the empty join only names t for
	// submissionMarksShownSQL, whose hand-in branch never reads it.
	err := s.pool.QueryRow(ctx, `SELECT f.user_id, a.workspace_id, COALESCE(f.blob_path, ''), f.kind, COALESCE(f.marked_copy_path, ''),
			EXISTS (SELECT 1 FROM assignment_done d WHERE d.assignment_id=a.id AND d.user_id=f.user_id),
			`+submissionMarksShownSQL+`
		FROM files f JOIN assignments a ON a.id=f.hand_in_assignment_id LEFT JOIN attempts t ON false
		WHERE f.id=$1 AND f.hand_in_assignment_id=$2 AND f.trashed_at IS NULL`, fileID, assignmentID).Scan(&owner, &wsID, &blob.Path, &blob.Kind, &blob.Copy, &handedIn, &shown)
	if isNoRows(err) {
		return SubmissionBlob{}, ErrNotFound
	}
	if err != nil {
		return SubmissionBlob{}, err
	}
	if owner == userID {
		// Nothing of staff's marking shows before the grade (S1).
		if !shown {
			blob.Copy = ""
		}
		return blob, nil
	}
	staff, err := s.assignmentStaff(ctx, s.pool, userID, wsID)
	if err != nil || !staff || !handedIn {
		return SubmissionBlob{}, ErrNotFound
	}
	return blob, nil
}
