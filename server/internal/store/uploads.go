package store

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

var (
	ErrUploadExpired = errors.New("upload session expired")
	ErrUploadState   = errors.New("upload session is not pending")
	// ErrTooManyOpenUploads refuses an upload past its uploader's
	// OpenUploadsPerUser.
	ErrTooManyOpenUploads = errors.New("too many uploads are open")
	// ErrUploadClientConflict refuses a client upload id that names another
	// destination, or that a concurrent upload took first.
	ErrUploadClientConflict = errors.New("the client upload id belongs to another upload")
	// ErrUploadCompleting refuses a complete or a cancel of an upload another
	// complete holds (ClaimUploadCompletion).
	ErrUploadCompleting = errors.New("another complete is finishing the upload")
)

// OpenUploadsPerUser caps an uploader's pending browser uploads, source files
// and editor assets together (Epo 2026-12-02). Drive imports do not count.
const OpenUploadsPerUser = 8

// ClientUploadReuse is how long after it completes a source upload's client
// id still returns its file (Epo 2026-12-02).
const ClientUploadReuse = 24 * time.Hour

// uploadPresignGrace is how long an abandoned upload's objects wait before the
// reaper takes them. It has to outlast the presigned PUT URL: a request already
// in flight can still create the object after the row is written off, and
// deleting early would leave that object unreferenced and unqueued forever.
const uploadPresignGrace = 24 * time.Hour

type UploadSession struct {
	FilmDisplay *FilmDisplay
	ID          string
	WorkspaceID string
	// UserID is the storage owner charged for the reservation; CreatedBy is the
	// uploader, which may be a collaborator rather than the workspace owner.
	UserID    string
	CreatedBy *string
	TopicID   *string
	TopicName string
	// Hidden: the file starts hidden from members (Epo 2026-11-04).
	Hidden       bool
	ObjectPath   string
	FinalPath    string
	Name         string
	Kind         string
	ContentType  string
	DeclaredSize int64
	ParseMode    string
	Status       string
	FileID       *string
	ExpiresAt    time.Time
	// ReadPaper: the file goes in a paper that marking reads (a graded quiz's
	// answered by upload; a file's graded quiz is marked by hand).
	ReadPaper bool
}

type NewUploadSession struct {
	FilmDisplay  *FilmDisplay
	ID           string
	WorkspaceID  string
	CreatedBy    string
	TopicID      *string
	TopicName    string
	Hidden       bool
	ObjectPath   string
	FinalPath    string
	Name         string
	Kind         string
	ContentType  string
	DeclaredSize int64
	ParseMode    string
	ExpiresAt    time.Time
	BatchID      string
	// AttemptID makes the upload a file of that running paper attempt, within the
	// submission bounds, reserving nothing and free until its submission is
	// billed to the assignment's maker (Epo 2026-12-01).
	AttemptID string
	// HandInID makes the upload a file of the uploader's hand-in on that
	// unmarked assignment, the same way.
	HandInID string
	// ClientUploadID is the browser's id for the file (ReuseClientUpload).
	ClientUploadID string
}

// OpenSourceBatch records a submission's batch on its first upload reservation
// or import request and touches it on later ones. A batch id held by another
// actor, workspace or source conflicts.
func (s *Store) OpenSourceBatch(ctx context.Context, id, workspaceID, userID, source string, total int) error {
	err := s.pool.QueryRow(ctx, `INSERT INTO source_batches (id, workspace_id, user_id, source, total)
		VALUES ($1,NULLIF($2,''),$3,$4,$5)
		ON CONFLICT (id) DO UPDATE SET updated_at=now()
		WHERE source_batches.workspace_id IS NOT DISTINCT FROM NULLIF($2,'') AND source_batches.user_id=$3
			AND source_batches.source=$4
		RETURNING id`, id, workspaceID, userID, source, total).Scan(&id)
	if isNoRows(err) {
		return ErrConflict
	}
	return err
}

// FailSourceBatchFile counts a refused reservation or import request as a
// failed file.
func (s *Store) FailSourceBatchFile(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `SELECT source_batch_settle($1, 0, 1)`, id)
	return err
}

// RemoveSourceBatchFile counts a file the user removed before its upload
// started as removed (Epo 2026-10-22).
func (s *Store) RemoveSourceBatchFile(ctx context.Context, id string) error {
	_, err := s.pool.Exec(ctx, `SELECT source_batch_settle($1, 0, 0, 1)`, id)
	return err
}

// SourceBatchIdle closes batches idle this long, counting their unsettled files
// as failed (tab closed, file never sent).
const SourceBatchIdle = time.Hour

// SettleSourceBatches closes idle batches, then takes the batches that have
// notified: their rows are deleted and their notifications returned for the
// live push. A late file of a deleted batch settles nothing.
func (s *Store) SettleSourceBatches(ctx context.Context) ([]Notification, error) {
	if _, err := s.pool.Exec(ctx, `SELECT source_batch_settle(id, 0, total-done-failed-removed)
		FROM (SELECT id, total, done, failed, removed FROM source_batches
			WHERE notified_at IS NULL AND updated_at < now() - make_interval(secs => $1)
			ORDER BY updated_at LIMIT 100) idle`, SourceBatchIdle.Seconds()); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `WITH taken AS (
			DELETE FROM source_batches WHERE id IN (
				SELECT id FROM source_batches WHERE notified_at IS NOT NULL
				LIMIT 100 FOR UPDATE SKIP LOCKED)
			RETURNING notification_id)
		SELECT n.id, n.kind, n.data, COALESCE(n.href,''), n.at, n.user_id, COALESCE(n.workspace_id,'')
		FROM taken JOIN notifications n ON n.id=taken.notification_id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (Notification, error) {
		var n Notification
		err := row.Scan(&n.ID, &n.Kind, &n.Data, &n.Href, &n.At, &n.UserID, &n.WorkspaceID)
		return n, err
	})
}

func (s *Store) CreateUploadSession(ctx context.Context, in NewUploadSession) (UploadSession, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return UploadSession{}, err
	}
	defer tx.Rollback(ctx)
	if in.AttemptID != "" {
		// The attempt's workspace first, as submitting takes it.
		if err := lockAttemptWorkspaceTx(ctx, tx, in.AttemptID); err != nil {
			return UploadSession{}, err
		}
	}
	if in.HandInID != "" {
		if _, _, err := lockHandInTx(ctx, tx, in.HandInID); err != nil {
			return UploadSession{}, err
		}
	}
	submission := in.AttemptID != "" || in.HandInID != ""
	// A paper's or hand-in's file is the member's work: admitAccountTx below admits it.
	if !submission {
		if _, err := s.lockFileEditorMutationTx(ctx, tx, in.WorkspaceID, in.CreatedBy, in.CreatedBy); err != nil {
			return UploadSession{}, err
		}
	}
	if err := s.assertUploadTopicFitsTx(ctx, tx, in.WorkspaceID, in.TopicName); err != nil {
		return UploadSession{}, err
	}
	// The uploader pays (Sam 2026-10-18); a submission reserves nothing, as no
	// one pays for it (Epo 2026-11-25).
	var reserved int64
	if submission {
		if in.WorkspaceID != "" || (in.AttemptID != "" && in.HandInID != "") {
			return UploadSession{}, ErrPaperClosed
		}
		// Account before attempt, as submitting takes them.
		if err := s.admitAccountTx(ctx, tx, in.CreatedBy); err != nil {
			return UploadSession{}, err
		}
		if in.AttemptID != "" {
			if err := s.checkPaperUploadTx(ctx, tx, in.AttemptID, in.CreatedBy, in.DeclaredSize, time.Now()); err != nil {
				return UploadSession{}, err
			}
		} else if err := s.checkHandInUploadTx(ctx, tx, in.HandInID, in.CreatedBy, in.DeclaredSize); err != nil {
			return UploadSession{}, err
		}
	} else {
		if err := s.reserveStorageTx(ctx, tx, in.CreatedBy, in.DeclaredSize); err != nil {
			return UploadSession{}, err
		}
		reserved = in.DeclaredSize
	}
	if in.WorkspaceID != "" {
		if err := s.gateWorkspaceFilesTx(ctx, tx, in.WorkspaceID, 1); err != nil {
			return UploadSession{}, err
		}
	}
	if err := s.gateOpenUploadsTx(ctx, tx, in.CreatedBy); err != nil {
		return UploadSession{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO upload_sessions
		(id, target, workspace_id, user_id, created_by, topic_id, topic_name,
		 object_path, final_path, name, kind, content_type, declared_size, reserved_size, parse_mode,
		 expires_at, batch_id, hidden, attempt_id, hand_in_assignment_id, submission, client_upload_id, film_display)
		VALUES ($1,'source',NULLIF($2,''),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$19,$13,$14,$15,$16,NULLIF($17,''),NULLIF($18,''),$20,NULLIF($21,''),$22)`,
		in.ID, in.WorkspaceID, in.CreatedBy, nullStr(in.CreatedBy), in.TopicID, in.TopicName,
		in.ObjectPath, in.FinalPath,
		in.Name, in.Kind, in.ContentType, in.DeclaredSize, in.ParseMode,
		in.ExpiresAt, nullStr(in.BatchID), in.Hidden, in.AttemptID, in.HandInID, reserved, in.AttemptID != "" || in.HandInID != "",
		in.ClientUploadID, in.FilmDisplay)
	if isUniqueViolation(err) && in.ClientUploadID != "" {
		return UploadSession{}, ErrUploadClientConflict
	}
	if err != nil {
		return UploadSession{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return UploadSession{}, err
	}
	return s.GetUploadSession(ctx, in.ID)
}

// openUploadsSQL counts an uploader's open browser uploads: pending source
// and editor-asset sessions, not past their deadline, that no drive import
// holds.
const openUploadsSQL = `SELECT count(*) FROM upload_sessions s
	WHERE s.created_by=$1 AND s.status='pending' AND s.expires_at > now()
		AND NOT EXISTS (SELECT 1 FROM source_import_jobs j WHERE j.upload_session_id=s.id)`

// gateOpenUploadsTx refuses a new browser upload past OpenUploadsPerUser,
// counted under the uploader's storage row lock, so two creates cannot both
// take the last place.
func (s *Store) gateOpenUploadsTx(ctx context.Context, tx pgx.Tx, uploaderID string) error {
	if err := s.lockStorageRowTx(ctx, tx, uploaderID); err != nil {
		return err
	}
	var open int
	if err := tx.QueryRow(ctx, openUploadsSQL, uploaderID).Scan(&open); err != nil {
		return err
	}
	if open >= OpenUploadsPerUser {
		return ErrTooManyOpenUploads
	}
	return nil
}

// AssertOpenUploadRoom refuses an upload past OpenUploadsPerUser before it
// waits for its upload rate class; the reservation counts again under lock.
func (s *Store) AssertOpenUploadRoom(ctx context.Context, uploaderID string) error {
	var open int
	if err := s.pool.QueryRow(ctx, openUploadsSQL, uploaderID).Scan(&open); err != nil {
		return err
	}
	if open >= OpenUploadsPerUser {
		return ErrTooManyOpenUploads
	}
	return nil
}

// UploadDestination is where a source upload lands: a workspace and its
// topic (an existing one, or one named to be made), or with no workspace a
// standalone file, a paper attempt's file or a hand-in's.
type UploadDestination struct {
	WorkspaceID, AttemptID, HandInID string
	TopicID                          *string
	TopicName                        string
}

// same compares topic names as a topic is found by name: ignoring case.
func (d UploadDestination) same(o UploadDestination) bool {
	return d.WorkspaceID == o.WorkspaceID && d.AttemptID == o.AttemptID && d.HandInID == o.HandInID &&
		ptrValue(d.TopicID) == ptrValue(o.TopicID) && strings.EqualFold(d.TopicName, o.TopicName)
}

func ptrValue(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// ClientUploadReused is what an earlier upload of the same client id left: a
// pending session to send the bytes to again, or the file it made.
type ClientUploadReused struct {
	Session *UploadSession
	File    *File
}

// ReuseClientUpload finds the uploader's earlier upload of clientID (Epo
// 2026-12-02; its destination read as the workspace and topic too): one still
// pending returns its session, one completed within ClientUploadReuse whose
// file is live and still in that workspace and topic returns the file, and
// either moves to batchID, the submission the user added the file to again;
// the batch it leaves counts it as removed. Anything else
// frees the id and returns nothing, so a new upload starts. An id naming
// another destination is ErrUploadClientConflict.
func (s *Store) ReuseClientUpload(ctx context.Context, uploaderID, clientID string, dest UploadDestination, batchID string) (ClientUploadReused, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ClientUploadReused{}, err
	}
	defer tx.Rollback(ctx)
	// The workspace first, as a create or a complete takes it before the
	// session: a batch this settles may notify, which takes the workspace's
	// key, and taking it while holding the session would deadlock with a
	// create of the same id waiting on the session under the workspace lock.
	if dest.WorkspaceID != "" {
		if _, err := tx.Exec(ctx, `SELECT 1 FROM workspaces WHERE id=$1 FOR KEY SHARE`, dest.WorkspaceID); err != nil {
			return ClientUploadReused{}, err
		}
	}
	var (
		id, status, oldBatch string
		was                  UploadDestination
		fileID               *string
		expiresAt            time.Time
		completedAt          *time.Time
	)
	err = tx.QueryRow(ctx, `SELECT id, status, COALESCE(workspace_id,''), COALESCE(attempt_id,''),
			COALESCE(hand_in_assignment_id,''), topic_id, topic_name, COALESCE(batch_id,''), file_id, expires_at, completed_at
		FROM upload_sessions WHERE target='source' AND created_by=$1 AND client_upload_id=$2 FOR UPDATE`,
		uploaderID, clientID).Scan(&id, &status, &was.WorkspaceID, &was.AttemptID, &was.HandInID, &was.TopicID, &was.TopicName,
		&oldBatch, &fileID, &expiresAt, &completedAt)
	if isNoRows(err) {
		return ClientUploadReused{}, nil
	}
	if err != nil {
		return ClientUploadReused{}, err
	}
	if !was.same(dest) {
		return ClientUploadReused{}, ErrUploadClientConflict
	}
	var reused ClientUploadReused
	switch {
	case status == "pending" && time.Now().Before(expiresAt):
		if oldBatch != batchID {
			if _, err := tx.Exec(ctx, `UPDATE upload_sessions SET batch_id=NULLIF($2,'') WHERE id=$1`, id, batchID); err != nil {
				return ClientUploadReused{}, err
			}
			if err := settleMovedBatchFileTx(ctx, tx, oldBatch); err != nil {
				return ClientUploadReused{}, err
			}
		}
		session, err := scanUploadSession(tx.QueryRow(ctx, `SELECT `+uploadSessionCols+uploadSessionFrom+`id=$1`, id))
		if err != nil {
			return ClientUploadReused{}, err
		}
		reused.Session = &session
	case status == "completed" && fileID != nil && completedAt != nil && time.Since(*completedAt) < ClientUploadReuse:
		file, fileBatch, err := liveUploadedFileTx(ctx, tx, *fileID, dest)
		if err != nil {
			return ClientUploadReused{}, err
		}
		if file == nil {
			break
		}
		if err := moveFileBatchTx(ctx, tx, *file, fileBatch, batchID); err != nil {
			return ClientUploadReused{}, err
		}
		reused.File = file
	}
	if reused == (ClientUploadReused{}) {
		if _, err := tx.Exec(ctx, `UPDATE upload_sessions SET client_upload_id=NULL WHERE id=$1`, id); err != nil {
			return ClientUploadReused{}, err
		}
	}
	return reused, tx.Commit(ctx)
}

// liveUploadedFileTx is an upload's file while it is not trashed and still
// in dest's workspace and topic (moved, it is no longer where the user adds
// the file again), with the batch it still settles ("" once settled).
func liveUploadedFileTx(ctx context.Context, tx pgx.Tx, fileID string, dest UploadDestination) (*File, string, error) {
	var live bool
	var batch string
	err := tx.QueryRow(ctx, `SELECT f.trashed_at IS NULL
			AND f.workspace_id IS NOT DISTINCT FROM NULLIF($2,'')
			AND CASE WHEN $3::text IS NOT NULL THEN f.topic_id IS NOT DISTINCT FROM $3
				WHEN $4 <> '' THEN lower(t.name) IS NOT DISTINCT FROM lower($4)
				ELSE f.topic_id IS NULL END,
			COALESCE(f.batch_id,'')
		FROM files f LEFT JOIN topics t ON t.id=f.topic_id WHERE f.id=$1`,
		fileID, dest.WorkspaceID, dest.TopicID, dest.TopicName).Scan(&live, &batch)
	if isNoRows(err) || (err == nil && !live) {
		return nil, "", nil
	}
	if err != nil {
		return nil, "", err
	}
	file, err := scanFile(tx.QueryRow(ctx, `SELECT `+fileCols+` FROM files WHERE id=$1`, fileID))
	if err != nil {
		return nil, "", err
	}
	return &file, batch, nil
}

// moveFileBatchTx counts a reused file in batch: a settled file's outcome
// at once, else the file settles batch when it is ready or failed, and the
// batch it leaves counts it as removed.
func moveFileBatchTx(ctx context.Context, tx pgx.Tx, file File, fileBatch, batch string) error {
	if fileBatch == batch {
		return nil
	}
	if fileBatch == "" {
		if file.Status != FileReady && file.Status != FileFailed {
			return nil
		}
		ready := 0
		if file.Status == FileReady {
			ready = 1
		}
		_, err := tx.Exec(ctx, `SELECT source_batch_settle($1, $2, $3)`, batch, ready, 1-ready)
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE files SET batch_id=NULLIF($2,'') WHERE id=$1`, file.ID, batch); err != nil {
		return err
	}
	return settleMovedBatchFileTx(ctx, tx, fileBatch)
}

// settleMovedBatchFileTx counts a file that moved to a later submission as
// removed from the one it left, never failed: that submission's row may still
// be uploading it (the same file dropped twice at once), and the file lands
// in the later one.
func settleMovedBatchFileTx(ctx context.Context, tx pgx.Tx, batch string) error {
	if batch == "" {
		return nil
	}
	_, err := tx.Exec(ctx, `SELECT source_batch_settle($1, 0, 0, 1)`, batch)
	return err
}

// ClientUpload is the caller's own browser upload session (target source),
// never a drive import's: completing or cancelling one is its uploader's
// alone (Sam 2026-10-18), and anyone else gets ErrNotFound.
func (s *Store) ClientUpload(ctx context.Context, id, uploaderID string) (UploadSession, error) {
	u, err := scanUploadSession(s.pool.QueryRow(ctx, `SELECT `+uploadSessionCols+uploadSessionFrom+`id=$1
		AND created_by=$2 AND NOT EXISTS (SELECT 1 FROM source_import_jobs j WHERE j.upload_session_id=upload_sessions.id)`,
		id, uploaderID))
	if isNoRows(err) {
		return u, ErrNotFound
	}
	return u, err
}

func scanUploadSession(row interface{ Scan(...any) error }) (UploadSession, error) {
	var u UploadSession
	err := row.Scan(&u.ID, &u.WorkspaceID, &u.UserID, &u.CreatedBy, &u.TopicID, &u.TopicName, &u.Hidden, &u.ObjectPath, &u.FinalPath,
		&u.Name, &u.Kind, &u.ContentType, &u.DeclaredSize, &u.ParseMode,
		&u.Status, &u.FileID, &u.ExpiresAt, &u.FilmDisplay, &u.ReadPaper)
	return u, err
}

const uploadSessionCols = `id, COALESCE(workspace_id, ''), user_id, created_by, topic_id, topic_name, hidden, object_path, final_path,
	name, kind, content_type, declared_size, parse_mode, status, file_id, expires_at, film_display,
	EXISTS(SELECT 1 FROM attempts t JOIN assignments a ON a.id=t.assignment_id
		WHERE t.id=upload_sessions.attempt_id AND NOT a.paper_file)`

// uploadSessionFrom restricts the shared table to the source flow, so an
// editor-asset upload id can never be driven through the file finalize path.
const uploadSessionFrom = ` FROM upload_sessions WHERE target='source' AND `

func (s *Store) GetUploadSession(ctx context.Context, id string) (UploadSession, error) {
	u, err := scanUploadSession(s.pool.QueryRow(ctx,
		`SELECT `+uploadSessionCols+uploadSessionFrom+`id=$1`, id))
	if isNoRows(err) {
		return u, ErrNotFound
	}
	return u, err
}

// FinalizeUploadSession creates the source and its first pipeline job exactly once,
// after its bytes are stored (a browser upload's one PUT, a drive import's
// promotion). sourceSHA256 is the stored bytes' SHA-256 as the gateway hashed
// them ("" for an imported file without source sessions); a replayed
// completion ignores it.
//
// Only the account that reserved the upload completes it (Sam 2026-10-18);
// anyone else gets ErrNotFound.
func (s *Store) FinalizeUploadSession(ctx context.Context, actorID, uploadID, sourceETag, sourceSHA256, parser string) (File, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return File{}, err
	}
	defer tx.Rollback(ctx)

	var workspaceID, payerID, attemptID, handInID string
	var createdBy *string
	var submission bool
	if err := tx.QueryRow(ctx, `SELECT COALESCE(workspace_id, ''), user_id, created_by, COALESCE(attempt_id, ''),
			COALESCE(hand_in_assignment_id, ''), submission`+uploadSessionFrom+`id=$1`, uploadID).
		Scan(&workspaceID, &payerID, &createdBy, &attemptID, &handInID, &submission); err != nil {
		if isNoRows(err) {
			return File{}, ErrNotFound
		}
		return File{}, err
	}
	if actorID == "" || createdBy == nil || *createdBy != actorID {
		return File{}, ErrNotFound
	}
	// A submission whose attempt or assignment went (ON DELETE SET NULL) never
	// lands as an ordinary file.
	if submission && attemptID == "" && handInID == "" {
		return File{}, ErrNotFound
	}
	if attemptID != "" {
		// A paper's file joins only an attempt still taking files. Locks go
		// workspace, account, attempt, as submitting takes them.
		if err := lockAttemptWorkspaceTx(ctx, tx, attemptID); err != nil {
			return File{}, err
		}
		if err := s.admitAccountTx(ctx, tx, actorID); err != nil {
			return File{}, err
		}
		var open bool
		if err := tx.QueryRow(ctx, `SELECT paper='upload' AND submitted_at IS NULL FROM attempts WHERE id=$1 FOR UPDATE`, attemptID).Scan(&open); err != nil {
			return File{}, err
		}
		if !open {
			return File{}, ErrPaperClosed
		}
	} else if handInID != "" {
		// A hand-in's file joins only a hand-in still open, in the same lock order.
		if _, _, err := lockHandInTx(ctx, tx, handInID); err != nil {
			return File{}, err
		}
		if err := s.admitAccountTx(ctx, tx, actorID); err != nil {
			return File{}, err
		}
		if err := s.openHandInTx(ctx, tx, handInID, actorID); err != nil {
			return File{}, err
		}
	} else if _, err := s.lockFileEditorMutationTx(ctx, tx, workspaceID, payerID, actorID); err != nil {
		return File{}, err
	}
	if err := s.lockStorageRowTx(ctx, tx, payerID); err != nil {
		return File{}, err
	}

	file, err := s.finalizeUploadSessionTx(
		ctx, tx, uploadID, sourceETag, sourceSHA256, parser,
	)
	if err != nil {
		return File{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return File{}, err
	}
	return file, nil
}

func (s *Store) finalizeUploadSessionTx(
	ctx context.Context,
	tx pgx.Tx,
	uploadID, sourceETag, sourceSHA256, parser string,
) (File, error) {
	u, err := scanUploadSession(tx.QueryRow(ctx,
		`SELECT `+uploadSessionCols+uploadSessionFrom+`id=$1 FOR UPDATE`, uploadID))
	if isNoRows(err) {
		return File{}, ErrNotFound
	}
	if err != nil {
		return File{}, err
	}
	if u.Status == "completed" && u.FileID != nil {
		file, err := scanFile(tx.QueryRow(ctx,
			`SELECT `+fileCols+` FROM files WHERE id=$1`, *u.FileID))
		if isNoRows(err) {
			return File{}, ErrNotFound
		}
		return file, err
	}
	if u.Status != "pending" {
		return File{}, ErrUploadState
	}
	if time.Now().UTC().After(u.ExpiresAt) {
		return File{}, ErrUploadExpired
	}

	topicID, err := s.resolveUploadTopicID(ctx, tx, u.WorkspaceID, u.TopicID, u.TopicName)
	if err != nil {
		return File{}, err
	}
	fileID := uid("f")
	now := time.Now().UTC()
	processingPlan, err := sourceupload.BuildProcessingPlan(u.Name, u.Kind, u.ParseMode)
	if err != nil {
		return File{}, err
	}
	var paper, handIn, unread bool
	if err := tx.QueryRow(ctx, `SELECT s.attempt_id IS NOT NULL, s.hand_in_assignment_id IS NOT NULL, COALESCE(a.paper_file, false)
		FROM upload_sessions s LEFT JOIN attempts t ON t.id=s.attempt_id LEFT JOIN assignments a ON a.id=t.assignment_id
		WHERE s.id=$1`, u.ID).Scan(&paper, &handIn, &unread); err != nil {
		return File{}, err
	}
	// Nothing reads a hand-in's files, nor a paper's on a file's graded quiz
	// (handInPaperTx): they are stored, never parsed (nor converted). Marking
	// reads any paper's PDFs and images as pictures.
	pictures := paper && (u.Kind == string(FilePDF) || u.Kind == string(FileImage))
	ready := processingPlan.Route == sourceupload.RouteStoreOnly || handIn || unread || pictures
	status := "pending"
	if ready {
		status = "ready"
	}
	// The SHA-256 every source session names from the first open (Epo
	// 2026-10-17); ingest and the first save write the same value.
	// A file hidden from members is hidden from its insert on (Epo 2026-11-04).
	// A paper's or hand-in's file goes last in it; it is no file of the Files
	// list, so it never joins Recent.
	_, err = tx.Exec(ctx, `INSERT INTO files
		(id, workspace_id, user_id, created_by, topic_id, name, kind, size_bytes, added_at, status, parser, blob_path, source_etag, parse_mode, batch_id, source_sha256, hidden,
		 attempt_id, hand_in_assignment_id, film_display, submission_position)
		SELECT $1,NULLIF($2,''),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,
			s.batch_id,NULLIF($16,''),$17, s.attempt_id, s.hand_in_assignment_id, s.film_display,
			CASE WHEN s.attempt_id IS NOT NULL THEN
				(SELECT COALESCE(max(f.submission_position), 0) + 1 FROM files f WHERE f.attempt_id = s.attempt_id)
			WHEN s.hand_in_assignment_id IS NOT NULL THEN
				(SELECT COALESCE(max(f.submission_position), 0) + 1 FROM files f
				 WHERE f.hand_in_assignment_id = s.hand_in_assignment_id AND f.user_id = s.user_id) END
		FROM upload_sessions s WHERE s.id=$15`,
		fileID, u.WorkspaceID, u.UserID, u.CreatedBy, topicID, u.Name, u.Kind, u.DeclaredSize,
		now, status, parser, u.FinalPath, sourceETag, u.ParseMode, u.ID, sourceSHA256, u.Hidden)
	if err != nil {
		return File{}, err
	}
	if u.CreatedBy != nil && !paper && !handIn {
		if err := markCreatedTx(ctx, tx, *u.CreatedBy, OpenFile, fileID); err != nil {
			return File{}, err
		}
	}

	if !ready {
		queued, err := s.queueIngestTx(ctx, tx, u, fileID, parser, sourceETag, processingPlan)
		if err != nil {
			return File{}, err
		}
		if !queued {
			status, ready = "ready", true
		}
	}

	if _, err := tx.Exec(ctx, `UPDATE upload_sessions
		SET status='completed', file_id=$2, source_etag=$3, completed_at=now()
		WHERE id=$1`, uploadID, fileID, sourceETag); err != nil {
		return File{}, err
	}
	file := File{
		ID: fileID, WorkspaceID: u.WorkspaceID, TopicID: topicID,
		Name: u.Name, Kind: FileKind(u.Kind), SizeBytes: u.DeclaredSize,
		AddedAt: now, Status: FileStatus(status), Indexed: false, HasBytes: u.FinalPath != "", Revision: 1,
		Hidden: u.Hidden, FilmDisplay: u.FilmDisplay,
	}
	if ready && FileKind(u.Kind) == FilePDF {
		previewURL := "/api/files/" + fileID + "/preview"
		file.PreviewURL = &previewURL
	}
	return file, nil
}

// SweepExpiredUploads writes off reservations whose deadline passed without a
// completion (a drive import never completed, an upload request that died). It covers both upload targets, because they share the
// table, and processes each session in its own transaction so one wedged row
// cannot block the batch behind it.
//
// Nothing here talks to the bucket. Expiry only queues object paths; the reaper
// drains that queue, which is also how objects orphaned by cascading deletes get
// collected.
func (s *Store) SweepExpiredUploads(ctx context.Context, limit int) (int, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, target FROM upload_sessions
		WHERE status='pending' AND expires_at < now()
			AND (complete_claim_until IS NULL OR complete_claim_until <= now())
		ORDER BY expires_at LIMIT $1`, limit)
	if err != nil {
		return 0, err
	}
	type staleUpload struct{ id, target string }
	var stale []staleUpload
	for rows.Next() {
		var item staleUpload
		if err := rows.Scan(&item.id, &item.target); err != nil {
			rows.Close()
			return 0, err
		}
		stale = append(stale, item)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return 0, err
	}

	swept := 0
	var firstErr error
	for _, item := range stale {
		var err error
		if item.target == "editor_asset" {
			err = s.MarkEditorAssetUploadExpired(ctx, item.id)
		} else {
			err = s.MarkUploadExpired(ctx, item.id)
		}
		// A complete claimed it since: a later sweep takes it if it fails.
		if errors.Is(err, ErrUploadCompleting) {
			continue
		}
		if err != nil {
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		swept++
	}
	return swept, firstErr
}

// ClaimUploadCompletion claims a pending upload of either target for one
// complete until lease passes, so two completes of one upload never run their
// bucket steps together; a crashed complete's claim lapses. It answers the
// claim, which releasing the upload after a failed complete names. An upload
// another complete holds is ErrUploadCompleting, and one no longer pending
// ErrUploadState.
func (s *Store) ClaimUploadCompletion(ctx context.Context, id string, lease time.Duration) (string, error) {
	claim := uid("claim")
	err := s.pool.QueryRow(ctx, `UPDATE upload_sessions
		SET complete_claim=$2, complete_claim_until=now() + make_interval(secs => $3)
		WHERE id=$1 AND status='pending' AND (complete_claim_until IS NULL OR complete_claim_until <= now())
		RETURNING id`, id, claim, lease.Seconds()).Scan(&id)
	if !isNoRows(err) {
		return claim, err
	}
	var pending bool
	err = s.pool.QueryRow(ctx, `SELECT status='pending' FROM upload_sessions WHERE id=$1`, id).Scan(&pending)
	switch {
	case isNoRows(err):
		return "", ErrNotFound
	case err != nil:
		return "", err
	case pending:
		return "", ErrUploadCompleting
	}
	return "", ErrUploadState
}

// claimHeldTx is whether a pending upload may be released by the caller
// holding claim ("" for a cancel or the sweeper): the claim's holder may,
// whether or not it lapsed, unless another complete took it over, and anyone
// else only while no complete holds it. A refused one is ErrUploadCompleting,
// except for a failed complete whose claim another took, which leaves it to
// that complete (nil, false).
func claimHeldTx(ctx context.Context, tx pgx.Tx, id, claim string) (bool, error) {
	var holder string
	var held bool
	if err := tx.QueryRow(ctx, `SELECT COALESCE(complete_claim,''), COALESCE(complete_claim_until > now(), false)
		FROM upload_sessions WHERE id=$1 FOR UPDATE`, id).Scan(&holder, &held); err != nil {
		return false, err
	}
	switch {
	case claim != "":
		return holder == claim, nil
	case held:
		return false, ErrUploadCompleting
	}
	return true, nil
}

// MarkUploadExpired releases a source reservation and queues both of its object
// paths in the same transaction, so the accounting change and the cleanup that
// pays for it commit together; its batch counts it as failed. An upload a
// complete holds is ErrUploadCompleting.
func (s *Store) MarkUploadExpired(ctx context.Context, id string) error {
	return s.expireUpload(ctx, id, false, "")
}

// ReleaseFailedUpload releases an upload as MarkUploadExpired does after the
// complete holding claim failed, unless another complete took the claim over.
func (s *Store) ReleaseFailedUpload(ctx context.Context, id, claim string) error {
	return s.expireUpload(ctx, id, false, claim)
}

// CancelUpload releases an upload its uploader gave up as MarkUploadExpired
// does, except that one the user removed from the transfer panel counts as
// removed in its batch (Epo 2026-10-22), not failed.
func (s *Store) CancelUpload(ctx context.Context, id string, removed bool) error {
	return s.expireUpload(ctx, id, removed, "")
}

func (s *Store) expireUpload(ctx context.Context, id string, removed bool, claim string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var userID, batch string
	err = tx.QueryRow(ctx, `SELECT user_id, COALESCE(batch_id,'') FROM upload_sessions
		WHERE target='source' AND id=$1 AND status='pending'`, id).Scan(&userID, &batch)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	// Lock order: the payer's storage row, then the upload row, as
	// FinalizeUploadSession takes them, so a release (cancel, sweep, failed
	// complete) and a finalize of one upload never lock in opposite order.
	if err := s.lockStorageRowTx(ctx, tx, userID); err != nil {
		return err
	}
	if mine, err := claimHeldTx(ctx, tx, id, claim); err != nil || !mine {
		return err
	}
	// The expiry trigger counts a session with a batch as failed.
	if removed && batch != "" {
		if _, err := tx.Exec(ctx, `UPDATE upload_sessions SET batch_id=NULL WHERE id=$1`, id); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT source_batch_settle($1, 0, 0, 1)`, batch); err != nil {
			return err
		}
	}
	var objectPath, finalPath, attemptObjectPath string
	err = tx.QueryRow(ctx, `UPDATE upload_sessions SET status='expired'
		WHERE id=$1 AND status='pending'
		RETURNING object_path, final_path`, id).Scan(&objectPath, &finalPath)
	if isNoRows(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if err := tx.QueryRow(ctx, `SELECT COALESCE(attempt_object_path,'')
		FROM source_import_jobs WHERE upload_session_id=$1`, id).
		Scan(&attemptObjectPath); err != nil && !isNoRows(err) {
		return err
	}
	if err := s.EnqueueBlobDeletionTx(ctx, tx, uploadPresignGrace,
		objectPath, finalPath, attemptObjectPath); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `UPDATE source_import_jobs
		SET status='failed', completed_at=now(), lease_token=NULL,
			lease_expires_at=NULL, attempt_object_path=NULL,
			last_error_code='import_expired',
			last_error='source import expired before completion', updated_at=now()
		WHERE upload_session_id=$1
			AND status NOT IN ('succeeded','failed','cancelled')`, id); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// PruneUploadSessions drops sessions that have outlived their usefulness as an
// idempotency record. The delete trigger re-queues their paths, which is a no-op
// for a completed session because the file that took over final_path holds the
// reference.
func (s *Store) PruneUploadSessions(ctx context.Context) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM upload_sessions
		WHERE (status='completed' AND completed_at < now() - interval '30 days')
		   OR (status='expired' AND expires_at < now() - interval '7 days')`); err != nil {
		return err
	}
	_, err := s.pool.Exec(ctx, `DELETE FROM source_import_requests
		WHERE completed_at < now() - interval '30 days'
		   OR (response IS NULL AND created_at < now() - interval '1 day')`)
	return err
}

// queueIngestTx queues a finalized upload's first job on its uploader's
// credits (a legacy conversion with parsing off: on a system session). A
// paper's file the uploader has no credits for is kept ready with no parse
// instead (queued false): credits never refuse a paper (Epo 2026-11-08), its
// pages still render for marking, and marking then waits as No credits.
func (s *Store) queueIngestTx(ctx context.Context, tx pgx.Tx, u UploadSession, fileID, parser, sourceETag string, plan sourceupload.ProcessingPlan) (bool, error) {
	actor := ""
	if u.CreatedBy != nil {
		actor = *u.CreatedBy
	}
	reservationID, err := s.beginFileJobSessionTx(ctx, tx, actor, u.WorkspaceID, plan, u.ParseMode)
	if errors.Is(err, ErrCreditsExhausted) {
		var paper bool
		if err := tx.QueryRow(ctx, `SELECT attempt_id IS NOT NULL FROM upload_sessions WHERE id=$1`, u.ID).Scan(&paper); err != nil {
			return false, err
		}
		if paper {
			_, err := tx.Exec(ctx, `UPDATE files SET status='ready' WHERE id=$1`, fileID)
			return false, err
		}
	}
	if err != nil {
		return false, err
	}
	_, err = s.enqueueFileJobTx(ctx, tx, fileJob{
		actorID: actor, payerID: u.UserID, workspaceID: u.WorkspaceID, fileID: fileID,
		blobPath: u.FinalPath, kind: u.Kind, parser: parser, parseMode: u.ParseMode,
		sourceETag: sourceETag, reservationID: reservationID, sourceRevision: 1,
	}, plan)
	return err == nil, err
}
