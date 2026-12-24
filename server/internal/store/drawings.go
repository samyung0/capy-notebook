package store

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// A drawing answer (migration 0156): the board the member drew, always, as
// board JSON in its row (Epo 2026-12-12, migration 0215), and in the bucket
// its picture, the marking image the browser makes from the board, kept for
// good: an assignment's with the attempt like a paper's files (Epo
// 2026-12-02), a practice check's too, charged to the person attempting (Epo
// 2026-12-10), as every thumbnail of a drawing shows it.

// DrawingObject is one object a handler put in the bucket for a drawing.
type DrawingObject struct {
	Key   string
	Bytes int64
	Type  string
}

// DrawingPicture is a picture pasted on a drawing's board, by the id its image
// block names it by (migration 0166).
type DrawingPicture struct {
	SourceID string
	Object   DrawingObject
}

// Drawing is a stored drawing answer.
type Drawing struct {
	ID         string
	UserID     string
	AttemptID  string
	PartID     string
	BoardBytes int64
	ImageKey   string
	ImageType  string
	ImageBytes int64
	// PictureBytes is what the board's pasted pictures hold together.
	PictureBytes int64
	CreatedAt    time.Time
}

// ErrNotDrawingPart refuses a drawing for a part that is not a drawing part of
// the attempt's questions.
var ErrNotDrawingPart = errors.New("not a drawing part")

const drawingCols = `id, user_id, attempt_id, part_id, board_bytes,
	COALESCE(image_key, ''), COALESCE(image_type, ''), image_bytes, picture_bytes, created_at`

func scanDrawing(row pgx.Row) (Drawing, error) {
	var d Drawing
	err := row.Scan(&d.ID, &d.UserID, &d.AttemptID, &d.PartID, &d.BoardBytes,
		&d.ImageKey, &d.ImageType, &d.ImageBytes, &d.PictureBytes, &d.CreatedAt)
	return d, err
}

// DrawingPicturesError refuses an answer board whose pictures, the question's
// included, do not fit. It reads as its reason alone, worded for the learner
// rather than for a question's canvas.
type DrawingPicturesError struct{ Reason string }

func (e *DrawingPicturesError) Error() string { return e.Reason }

// Include the question's referenced files in the board budget without
// charging them to the learner. An answer's own file wins under the same
// source id, just as it does on read. Missing rows still take a slot, as does
// a picture that is not the quiz's (shows, the read's rule:
// DrawingQuestionPictures), whose size stays unsaid.
func checkDrawingPictures(ctx context.Context, q rowsQueryer, qs []map[string]any, partID string, own map[string]int64, shows func(EditorAsset) bool) error {
	if len(own) == 0 {
		return nil
	}
	inherited := drawingCanvasPictures(qs, partID)
	var ids []string
	for source, asset := range inherited {
		if _, ok := own[source]; !ok {
			ids = append(ids, asset)
		}
	}
	if len(ids)+len(own) > boardcatalog.PicturesMax {
		return &DrawingPicturesError{Reason: TooManyDrawingPictures}
	}
	rows, err := editorAssetsByID(ctx, q, ids)
	if err != nil {
		return err
	}
	var total int64
	for _, size := range own {
		total += size
	}
	// Every row of the quiz counts, whatever its status, as the draw counts it
	// (boardpictures.Files).
	for _, id := range ids {
		if row, ok := rows[id]; ok && shows(row) {
			total += row.SizeBytes
		}
	}
	if total > boardcatalog.PicturesBytesMax {
		return &DrawingPicturesError{Reason: boardcatalog.PicturesTooLarge()}
	}
	return nil
}

// TooManyDrawingPictures is the answer board's count refusal, as the drawing
// routes word it.
const TooManyDrawingPictures = "this drawing holds too many pictures"

// CheckDrawingPictures checks a practice answer to quiz quizID ("" for a
// question of no quiz) before grading or uploading it.
func (s *Store) CheckDrawingPictures(ctx context.Context, quizID string, qs []map[string]any, partID string, own map[string]int64) error {
	return checkDrawingPictures(ctx, s.pool, qs, partID, own, func(asset EditorAsset) bool {
		return quizID != "" && asset.MaterialID == quizID
	})
}

func checkDrawingPart(ctx context.Context, tx pgx.Tx, d drawingAttempt, partID string, own map[string]int64) error {
	var qs []map[string]any
	if json.Unmarshal(d.frozen, &qs) == nil {
		for _, q := range qs {
			if owner, ok := questions.DrawingParts(q)[partID]; ok && owner == partID {
				return checkDrawingPictures(ctx, tx, qs, partID, own, func(asset EditorAsset) bool {
					return asset.AssignmentID == d.assignmentID || d.quizID != "" && asset.MaterialID == d.quizID
				})
			}
		}
	}
	return ErrNotDrawingPart
}

// waitsOnAI says whether a graded part still waits on the AI's marking: Not
// marked, with no AI mark yet.
func waitsOnAI(p map[string]any) bool {
	pending, _ := p["pending"].(bool)
	_, marked := p["aiAwards"]
	return pending && !marked
}

// drawingAttempt is a member's running assignment attempt as a drawing reads it.
type drawingAttempt struct {
	frozen []byte
	// assignmentID and quizID hold its questions' pictures.
	assignmentID, quizID string
}

// inDrawingAttempt runs fn on the caller's own running attempt in a class they
// still belong to, as save and delete both need: anyone else's is ErrNotFound,
// a submitted one ErrAttemptFinished, and one whose time ran out is submitted
// first. commit false rolls back what fn did (a check before the bucket).
func (s *Store) inDrawingAttempt(ctx context.Context, userID, attemptID string, now time.Time, commit bool, fn func(pgx.Tx, drawingAttempt) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Workspace and assignment before the attempt, as a submit takes them.
	if err := lockAttemptWorkspaceTx(ctx, tx, attemptID); err != nil {
		return err
	}
	var r attemptRow
	var d drawingAttempt
	err = tx.QueryRow(ctx, `SELECT a.workspace_id, t.submitted_at, t.deadline_at, a.closed_at, a.no_late, a.due_at, a.questions, a.id,
			COALESCE((SELECT m.id FROM materials m WHERE m.assignment_id=a.id), '')
		FROM attempts t JOIN assignments a ON a.id=t.assignment_id
		WHERE t.id=$1 AND t.user_id=$2 FOR UPDATE OF t`, attemptID, userID).
		Scan(&r.wsID, &r.submitted, &r.deadline, &r.closedAt, &r.noLate, &r.dueAt, &d.frozen, &d.assignmentID, &d.quizID)
	if isNoRows(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if _, err := s.assignmentStaff(ctx, tx, userID, r.wsID); err != nil {
		return err
	}
	if r.submitted != nil {
		return ErrAttemptFinished
	}
	if r.expired(now) {
		_ = tx.Rollback(ctx)
		if err := s.finishAttemptIfRunning(ctx, attemptID, now); err != nil {
			return err
		}
		return ErrAttemptFinished
	}
	if err := fn(tx, d); err != nil {
		return err
	}
	if !commit {
		return nil
	}
	return tx.Commit(ctx)
}

// CheckAssignmentDrawing refuses, before anything reaches the bucket, a drawing
// that SaveAssignmentDrawing would refuse: not the caller's running attempt, not
// a drawing part, or an account that may not write. Past the storage limit it
// saves all the same (Epo 2026-11-08, superseding Q693's refusal). Save checks
// all of it again.
func (s *Store) CheckAssignmentDrawing(ctx context.Context, userID, attemptID, partID string, own map[string]int64, now time.Time) error {
	return s.inDrawingAttempt(ctx, userID, attemptID, now, false, func(tx pgx.Tx, d drawingAttempt) error {
		if err := checkDrawingPart(ctx, tx, d, partID, own); err != nil {
			return err
		}
		return s.admitAccountTx(ctx, tx, userID)
	})
}

// SaveAssignmentDrawing stores the board, its picture and its pasted pictures
// a member sent with Done for one part of their running attempt, replacing
// what that part held, under any marking: the picture stays with the attempt
// for staff, Regrade with AI and a teacher's agent (Epo 2026-12-02). The
// picture is charged to no one (Epo 2026-12-02, "not billed for now"); the
// board and pasted pictures are free until the assignment is billed, then on
// its maker's bill (Epo 2026-12-01). The pictures are already in the bucket,
// after CheckAssignmentDrawing; a refusal here (a race) leaves them to the
// orphan sweep.
func (s *Store) SaveAssignmentDrawing(ctx context.Context, userID, attemptID, partID string, board boardjson.Board, image *DrawingObject, pictures []DrawingPicture, now time.Time) (Drawing, error) {
	var saved Drawing
	err := s.inDrawingAttempt(ctx, userID, attemptID, now, true, func(tx pgx.Tx, d drawingAttempt) error {
		own := make(map[string]int64, len(pictures))
		for _, pic := range pictures {
			own[pic.SourceID] = pic.Object.Bytes
		}
		if err := checkDrawingPart(ctx, tx, d, partID, own); err != nil {
			return err
		}
		var err error
		saved, err = s.putDrawingTx(ctx, tx, userID, attemptID, partID, board, image, pictures, true)
		return err
	})
	return saved, err
}

// DeleteAssignmentDrawing forgets the drawing of one part of the member's
// running attempt, as Done on an emptied board leaves the part unanswered: it is
// neither submitted nor charged any longer. A part holding none is no error.
func (s *Store) DeleteAssignmentDrawing(ctx context.Context, userID, attemptID, partID string, now time.Time) error {
	return s.inDrawingAttempt(ctx, userID, attemptID, now, true, func(tx pgx.Tx, _ drawingAttempt) error {
		_, err := tx.Exec(ctx, `DELETE FROM drawings WHERE attempt_id=$1 AND part_id=$2`, attemptID, partID)
		return err
	})
}

// AssertStorageRoom checks, and rolls back, that userID's storage takes
// requested more bytes: a practice check of a drawing asks before it pays for
// marking (Epo 2026-11-07, Q694). The write's own gate still decides.
func (s *Store) AssertStorageRoom(ctx context.Context, userID string, requested int64) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	return s.gateStorageTx(ctx, tx, userID, requested)
}

// putDrawingTx upserts the part's drawing after the payer's gate passes for
// what it adds over what the part held, and replaces the board's pictures with
// the ones sent. pastLimit (an assignment's, free until its submission is
// billed to the assignment's maker) checks the account alone, not the storage
// limit.
func (s *Store) putDrawingTx(ctx context.Context, tx pgx.Tx, userID, attemptID, partID string, board boardjson.Board, image *DrawingObject, pictures []DrawingPicture, pastLimit bool) (Drawing, error) {
	var held int64
	err := tx.QueryRow(ctx, `SELECT board_bytes + image_bytes + picture_bytes FROM drawings
		WHERE attempt_id=$1 AND part_id=$2 FOR UPDATE`, attemptID, partID).Scan(&held)
	if err != nil && !isNoRows(err) {
		return Drawing{}, err
	}
	var pictureBytes int64
	for _, picture := range pictures {
		pictureBytes += picture.Object.Bytes
	}
	adds := board.Bytes + pictureBytes
	imageKey, imageType, imageBytes := (*string)(nil), (*string)(nil), int64(0)
	if image != nil {
		adds += image.Bytes
		imageKey, imageType, imageBytes = &image.Key, &image.Type, image.Bytes
	}
	switch {
	case pastLimit:
		if err := s.admitAccountTx(ctx, tx, userID); err != nil {
			return Drawing{}, err
		}
	case adds > held:
		if err := s.gateStorageTx(ctx, tx, userID, adds-held); err != nil {
			return Drawing{}, err
		}
	}
	// An assignment's drawing is charged to no one until its attempt is
	// submitted and the assignment billed, then to the assignment's maker (Epo
	// 2026-12-01, migration 0202), its kept picture never (Epo 2026-12-02,
	// migration 0207).
	saved, err := scanDrawing(tx.QueryRow(ctx, `INSERT INTO drawings
		(id, user_id, attempt_id, part_id, board, board_bytes, image_key, image_type, image_bytes, picture_bytes, assignment)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
			(SELECT assignment_id IS NOT NULL FROM attempts WHERE id=$3))
		ON CONFLICT (attempt_id, part_id) DO UPDATE SET
			board=EXCLUDED.board, board_bytes=EXCLUDED.board_bytes,
			image_key=EXCLUDED.image_key, image_type=EXCLUDED.image_type,
			image_bytes=EXCLUDED.image_bytes, picture_bytes=EXCLUDED.picture_bytes, updated_at=now()
		RETURNING `+drawingCols,
		uid("dr"), userID, attemptID, partID, string(board.JSON), board.Bytes, imageKey, imageType, imageBytes, pictureBytes))
	if err != nil {
		return Drawing{}, err
	}
	// Every Done sends every picture on the board: the ones it held go.
	if _, err := tx.Exec(ctx, `DELETE FROM drawing_pictures WHERE drawing_id=$1`, saved.ID); err != nil {
		return Drawing{}, err
	}
	for _, picture := range pictures {
		if _, err := tx.Exec(ctx, `INSERT INTO drawing_pictures (drawing_id, source_id, object_key, bytes, type)
			VALUES ($1,$2,$3,$4,$5)`, saved.ID, picture.SourceID, picture.Object.Key, picture.Object.Bytes, picture.Object.Type); err != nil {
			return Drawing{}, err
		}
	}
	return saved, nil
}

// DrawingBoard is a stored drawing's board JSON, for a reader ReadableDrawing
// admitted.
func (s *Store) DrawingBoard(ctx context.Context, drawingID string) (json.RawMessage, error) {
	var board json.RawMessage
	err := s.pool.QueryRow(ctx, `SELECT board FROM drawings WHERE id=$1`, drawingID).Scan(&board)
	if isNoRows(err) {
		return nil, ErrNotFound
	}
	return board, err
}

// DrawingPictures are the pictures on a stored drawing's board, for a reader
// ReadableDrawing admitted.
func (s *Store) DrawingPictures(ctx context.Context, drawingID string) ([]DrawingPicture, error) {
	rows, err := s.pool.Query(ctx, `SELECT source_id, object_key, bytes, type FROM drawing_pictures
		WHERE drawing_id=$1 ORDER BY source_id`, drawingID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (DrawingPicture, error) {
		var p DrawingPicture
		return p, row.Scan(&p.SourceID, &p.Object.Key, &p.Object.Bytes, &p.Object.Type)
	})
}

// DrawingQuestionPictures are the pictures on the canvas a drawing was drawn
// on, by their ids on its board (Epo 2026-12-10, "im fine with pointing to
// teachers photos"): an answer's board points to its question's pictures
// instead of holding copies, so whoever reads the drawing loads them from the
// question, uncharged to the drawer. A running assignment reads its current
// questions. Submitted work and practice read the attempt's own copy.
// Only an image of the attempt's own quiz, or of its graded quiz and the quiz
// that owns, is one of its question's: the ids come from question JSON, which
// its author wrote. Any other, or one whose asset is gone, is left out: the
// board shows it as missing.
func (s *Store) DrawingQuestionPictures(ctx context.Context, d Drawing) ([]DrawingPicture, error) {
	var raw []byte
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(a.questions, t.questions) FROM attempts t
		LEFT JOIN assignments a ON a.id=t.assignment_id AND t.submitted_at IS NULL WHERE t.id=$1`, d.AttemptID).Scan(&raw)
	if isNoRows(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var qs []map[string]any
	if json.Unmarshal(raw, &qs) != nil {
		return nil, nil
	}
	pictures := drawingCanvasPictures(qs, d.PartID)
	if len(pictures) == 0 {
		return nil, nil
	}
	assets := make([]string, 0, len(pictures))
	for _, asset := range pictures {
		assets = append(assets, asset)
	}
	rows, err := s.pool.Query(ctx, `SELECT e.id, e.object_path, e.size_bytes, e.content_type
		FROM editor_assets e JOIN attempts t ON t.id=$2
		WHERE e.id = ANY($1) AND e.status='ready' AND e.purpose='image'
			AND (e.material_id=t.material_id OR e.assignment_id=t.assignment_id
				OR e.material_id=(SELECT m.id FROM materials m WHERE m.assignment_id=t.assignment_id))`, assets, d.AttemptID)
	if err != nil {
		return nil, err
	}
	objects := map[string]DrawingObject{}
	var id string
	var object DrawingObject
	if _, err := pgx.ForEachRow(rows, []any{&id, &object.Key, &object.Bytes, &object.Type}, func() error {
		objects[id] = object
		return nil
	}); err != nil {
		return nil, err
	}
	out := []DrawingPicture{}
	for _, source := range slices.Sorted(maps.Keys(pictures)) {
		if object, ok := objects[pictures[source]]; ok {
			out = append(out, DrawingPicture{SourceID: source, Object: object})
		}
	}
	return out, nil
}

// drawingCanvasPictures are the pictures of the canvas partID answers in:
// its own, or the group's or stem's its shared parts answer in.
func drawingCanvasPictures(qs []map[string]any, partID string) map[string]string {
	for _, q := range qs {
		parts, _ := q["parts"].([]any)
		for i, raw := range parts {
			if p, _ := raw.(map[string]any); p["id"] != partID {
				continue
			}
			canvas, ok := questions.PartAnswerCanvas(q, i)
			if !ok {
				return nil
			}
			return questions.CanvasPictures(canvas.Block)
		}
	}
	return nil
}

// AttemptDrawings are an attempt's drawings by part id.
func (s *Store) AttemptDrawings(ctx context.Context, attemptID string) (map[string]Drawing, error) {
	return attemptDrawingsTx(ctx, s.pool, attemptID)
}

func attemptDrawingsTx(ctx context.Context, q rowsQueryer, attemptID string) (map[string]Drawing, error) {
	rows, err := q.Query(ctx, `SELECT `+drawingCols+` FROM drawings WHERE attempt_id=$1`, attemptID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]Drawing{}
	for rows.Next() {
		d, err := scanDrawing(rows)
		if err != nil {
			return nil, err
		}
		out[d.PartID] = d
	}
	return out, rows.Err()
}

// withDrawingAnswers sets each drawing part's answer from the attempt's stored
// drawings, {"drawing": id}, and drops a drawing value the attempt doesn't hold:
// the browser never names a drawing the server didn't store for that part.
func withDrawingAnswers(answers map[string]any, drawings map[string]Drawing) map[string]any {
	out := make(map[string]any, len(answers)+len(drawings))
	for part, value := range answers {
		if m, ok := value.(map[string]any); ok {
			if _, named := m["drawing"]; named {
				continue
			}
		}
		out[part] = value
	}
	for part, d := range drawings {
		out[part] = map[string]any{"drawing": d.ID}
	}
	return out
}

// drawingTargets maps each drawing part of the questions before to the part
// its drawing goes under after (Epo 2026-11-24): the drawing part of its
// canvas there, the first part answering in it. A canvas is named by its
// question and where it sits (questions.DrawingCanvases), a group's an edit
// handed to its sub-part by that part's (questions.UngroupedCanvases); one no
// part answers in any more has no target, and its drawing is dropped.
func drawingTargets(before, after []map[string]any) map[string]string {
	leads := map[string]string{}
	for _, q := range after {
		id, _ := q["id"].(string)
		for part, canvas := range questions.DrawingCanvases(q) {
			leads[id+"\x00"+canvas] = part
		}
	}
	now := map[string]map[string]any{}
	for _, q := range after {
		id, _ := q["id"].(string)
		now[id] = q
	}
	out := map[string]string{}
	for _, q := range before {
		id, _ := q["id"].(string)
		renamed := map[string]string{}
		if next, ok := now[id]; ok {
			renamed = questions.UngroupedCanvases(q, next)
		}
		for part, canvas := range questions.DrawingCanvases(q) {
			if to, ok := renamed[canvas]; ok {
				canvas = to
			}
			if lead, ok := leads[id+"\x00"+canvas]; ok {
				out[part] = lead
			}
		}
	}
	return out
}

// moveDrawingsTx moves a running attempt's drawings to their targets
// (drawingTargets) and deletes the ones with none, which ends their charge,
// answering the drawings it holds then by part. A move only renames the row's
// part, so its bytes stay counted once.
func moveDrawingsTx(ctx context.Context, tx pgx.Tx, attemptID string, targets map[string]string) (map[string]Drawing, error) {
	stored, err := attemptDrawingsTx(ctx, tx, attemptID)
	if err != nil {
		return nil, err
	}
	held := make(map[string]Drawing, len(stored))
	var dropped, moved, to []string
	for part, d := range stored {
		target, ok := targets[part]
		switch {
		case !ok:
			dropped = append(dropped, d.ID)
			continue
		case target != part:
			moved, to = append(moved, d.ID), append(to, target)
			d.PartID = target
		}
		held[d.PartID] = d
	}
	// The dropped first: a part may take a drawing while holding one whose
	// canvas it no longer answers in.
	if len(dropped) > 0 {
		if _, err := tx.Exec(ctx, `DELETE FROM drawings WHERE id = ANY($1)`, dropped); err != nil {
			return nil, err
		}
	}
	if len(moved) > 0 {
		// Each steps aside under its own id first, as two may swap parts.
		if _, err := tx.Exec(ctx, `UPDATE drawings SET part_id=id WHERE id = ANY($1)`, moved); err != nil {
			return nil, err
		}
		if _, err := tx.Exec(ctx, `UPDATE drawings d SET part_id=m.part, updated_at=now()
			FROM unnest($1::text[], $2::text[]) AS m(id, part) WHERE d.id=m.id`, moved, to); err != nil {
			return nil, err
		}
	}
	return held, nil
}

// isDrawingAnswer says whether an answer value names a stored drawing.
func isDrawingAnswer(value any) bool {
	m, ok := value.(map[string]any)
	if !ok {
		return false
	}
	id, ok := m["drawing"].(string)
	return ok && id != ""
}

// keepQuizDrawingsTx stores a practice check's drawings with its attempt, once
// the attempt row exists, and names them in the attempt's answers.
func keepQuizDrawingsTx(ctx context.Context, s *Store, tx pgx.Tx, userID string, d AttemptDetail, answers map[string]any, drawings map[string]QuizDrawing) (AttemptDetail, error) {
	for partID, drawing := range drawings {
		if _, err := s.putDrawingTx(ctx, tx, userID, d.ID, partID, drawing.Board, drawing.Image, drawing.Pictures, false); err != nil {
			return d, err
		}
	}
	held, err := attemptDrawingsTx(ctx, tx, d.ID)
	if err != nil {
		return d, err
	}
	raw, err := json.Marshal(withDrawingAnswers(answers, held))
	if err != nil {
		return d, err
	}
	d.Answers = raw
	_, err = tx.Exec(ctx, `UPDATE attempts SET answers=$2 WHERE id=$1`, d.ID, raw)
	return d, err
}

// ReadableDrawing is a drawing its reader may open: the person who drew it, or
// an owner, editor or teaching assistant of the assignment's workspace. Nobody
// reads one through a shared page. Anything else is ErrNotFound.
func (s *Store) ReadableDrawing(ctx context.Context, userID, drawingID string) (Drawing, error) {
	d, err := scanDrawing(s.pool.QueryRow(ctx, `SELECT `+drawingCols+` FROM drawings WHERE id=$1`, drawingID))
	if isNoRows(err) {
		return Drawing{}, ErrNotFound
	}
	if err != nil {
		return Drawing{}, err
	}
	if d.UserID == userID {
		return d, nil
	}
	// A practice drawing is its drawer's alone.
	var wsID *string
	if err := s.pool.QueryRow(ctx, `SELECT a.workspace_id FROM attempts t
		JOIN assignments a ON a.id=t.assignment_id WHERE t.id=$1`, d.AttemptID).Scan(&wsID); err != nil && !isNoRows(err) {
		return Drawing{}, err
	}
	if wsID == nil {
		return Drawing{}, ErrNotFound
	}
	staff, err := s.assignmentStaff(ctx, s.pool, userID, *wsID)
	if err != nil || !staff {
		return Drawing{}, ErrNotFound
	}
	return d, nil
}

// sharedUnmarkedSQL holds while a drawing answering in a canvas above (its
// part's answer is shared) still has a part to mark: any shared canvas part
// of its question (q, the part p) not marked yet. The parts sharing one
// canvas are marked on one drawing (Epo 2026-11-23); a question with a
// shared group canvas and a shared stem canvas waits on both.
func sharedUnmarkedSQL(q, p string) string {
	return `(COALESCE((` + p + `->'answer'->>'shared')::boolean, false) AND EXISTS (
		SELECT 1 FROM jsonb_array_elements(` + q + `->'parts') s
		WHERE COALESCE((s->'answer'->>'shared')::boolean, false)
			AND (NOT s ? 'awarded' OR COALESCE((s->>'pending')::boolean, false))))`
}

// dropLeaverMarkedDrawingsTx deletes, as a member leaves or is removed, their
// drawings in the workspace's assignments whose parts are marked; the ones
// still waiting stay so staff can mark them (Epo 2026-11-06). The marks stay.
func dropLeaverMarkedDrawingsTx(ctx context.Context, tx pgx.Tx, wsID, userID string) error {
	_, err := tx.Exec(ctx, `DELETE FROM drawings d
		USING attempts t JOIN assignments a ON a.id=t.assignment_id
		WHERE d.attempt_id=t.id AND a.workspace_id=$1 AND t.user_id=$2
			AND t.submitted_at IS NOT NULL
			AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.questions) q,
				jsonb_array_elements(q->'parts') p
				WHERE p->>'id' = d.part_id AND p ? 'awarded'
					AND COALESCE((p->>'pending')::boolean, false) = false
					AND NOT `+sharedUnmarkedSQL("q", "p")+`)`, wsID, userID)
	return err
}

// markedDrawingSQL finds, for a practice drawing d of attempt t, the question
// and part it answers, only once that part is marked (graded, not waiting on
// anyone) and every part a shared drawing answers too.
var markedDrawingSQL = `SELECT q.n AS question, p.n AS part, jsonb_array_length(q.v->'parts') AS parts
	FROM jsonb_array_elements(COALESCE(t.questions, '[]'::jsonb)) WITH ORDINALITY q(v, n),
		jsonb_array_elements(q.v->'parts') WITH ORDINALITY p(v, n)
	WHERE p.v->>'id' = d.part_id AND p.v ? 'awarded'
		AND COALESCE((p.v->>'pending')::boolean, false) = false
		AND NOT ` + sharedUnmarkedSQL("q.v", "p.v") + `
	LIMIT 1`

// MarkedDrawing is one of a payer's marked practice drawings, for Files ›
// Canvas.
type MarkedDrawing struct {
	ID            string    `json:"id"`
	AttemptID     string    `json:"attemptId"`
	QuizName      string    `json:"quizName"`
	WorkspaceID   string    `json:"workspaceId,omitempty"`
	WorkspaceName string    `json:"workspaceName"`
	Question      int       `json:"question" doc:"The question's number, from 1"`
	Part          int       `json:"part,omitempty" doc:"The part's number from 1, when the question has more than one"`
	Bytes         int64     `json:"bytes"`
	CreatedAt     time.Time `json:"createdAt"`
	// ImageKey is the drawing's picture, its marking image, which the list
	// handler signs into ImageURL.
	ImageKey string  `json:"-"`
	ImageURL *string `json:"imageUrl,omitempty" doc:"Hour-stable presigned GET of the drawing's picture, the marking image its Done made; absent for a drawing kept without one"`
}

// MarkedDrawings is a page of the caller's marked drawings, newest first, with
// how many they have and what those hold in all.
type MarkedDrawings struct {
	Items      []MarkedDrawing `json:"items" nullable:"false"`
	Count      int             `json:"count"`
	TotalBytes int64           `json:"totalBytes"`
	NextCursor string          `json:"nextCursor,omitempty"`
}

// ListMarkedDrawings lists the practice drawings userID pays for whose parts
// are marked (Epo 2026-11-06), so they can delete them. An assignment's drawing
// is kept as handed in, shown on the assignment's page (Epo 2026-11-25) and
// billed to its maker (Epo 2026-12-01), so it is never listed here. f narrows the page by its quiz's
// workspace; Count and TotalBytes stay every drawing's, as Delete all
// deletes them all.
func (s *Store) ListMarkedDrawings(ctx context.Context, userID string, f ListFilter, cursor string, limit int) (MarkedDrawings, error) {
	out := MarkedDrawings{Items: []MarkedDrawing{}}
	if err := s.pool.QueryRow(ctx, `SELECT count(*), COALESCE(sum(d.board_bytes + d.image_bytes + d.picture_bytes), 0)
		FROM drawings d JOIN attempts t ON t.id = d.attempt_id
		WHERE d.user_id = $1 AND NOT d.assignment AND EXISTS (`+markedDrawingSQL+`)`, userID).
		Scan(&out.Count, &out.TotalBytes); err != nil {
		return out, err
	}
	after, afterID, err := decodeTimeCursor(cursor)
	if err != nil {
		return out, err
	}
	args := []any{userID, after, afterID, limit + 1}
	filter, err := f.where(&args, "", "NULLIF(t.workspace_id, '')")
	if err != nil {
		return out, err
	}
	rows, err := s.pool.Query(ctx, `SELECT d.id, d.attempt_id,
			COALESCE(t.quiz_name, ''), COALESCE(t.workspace_id, ''), COALESCE(t.workspace_name, ''), m.question, CASE WHEN m.parts > 1 THEN m.part ELSE 0 END,
			d.board_bytes + d.image_bytes + d.picture_bytes, d.created_at, COALESCE(d.image_key, '')
		FROM drawings d JOIN attempts t ON t.id = d.attempt_id
		CROSS JOIN LATERAL (`+markedDrawingSQL+`) m
		WHERE d.user_id = $1 AND NOT d.assignment AND ($2::timestamptz IS NULL OR (d.created_at, d.id) < ($2, $3))`+filter+`
		ORDER BY d.created_at DESC, d.id DESC
		LIMIT $4`, args...)
	if err != nil {
		return out, err
	}
	defer rows.Close()
	for rows.Next() {
		var d MarkedDrawing
		if err := rows.Scan(&d.ID, &d.AttemptID, &d.QuizName, &d.WorkspaceID, &d.WorkspaceName,
			&d.Question, &d.Part, &d.Bytes, &d.CreatedAt, &d.ImageKey); err != nil {
			return out, err
		}
		out.Items = append(out.Items, d)
	}
	if err := rows.Err(); err != nil {
		return out, err
	}
	if len(out.Items) > limit {
		out.Items = out.Items[:limit]
		last := out.Items[limit-1]
		out.NextCursor = encodeTimeCursor(last.CreatedAt, last.ID)
	}
	return out, nil
}

// DeleteMarkedDrawings deletes the payer's marked practice drawings: the ids
// given, or every one when ids is nil; an assignment's is never deleted (Epo
// 2026-11-25). Their marks stay; results then say the drawing was deleted. It
// returns how many went.
func (s *Store) DeleteMarkedDrawings(ctx context.Context, userID string, ids []string) (int, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM drawings d USING attempts t
		WHERE t.id = d.attempt_id AND d.user_id = $1 AND NOT d.assignment
			AND ($2::text[] IS NULL OR d.id = ANY($2))
			AND EXISTS (`+markedDrawingSQL+`)`, userID, ids)
	return int(tag.RowsAffected()), err
}
