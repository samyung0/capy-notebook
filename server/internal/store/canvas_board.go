package store

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// A canvas's board as agents read and write it (todo-canvas-mcp.md §6): the
// collaboration server reads the board as records and applies agent ops
// through the canvas's room (POST /internal/boards/read and /edit, §6.4),
// under the secret /internal/documents/* use. Its refusals are EditRefusals,
// as a document edit's are.

// CanvasBounds is the box a board's records fit in.
type CanvasBounds struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

// CanvasBoard is a board read (§6.2, §6.4): its version, bounds, record count
// and a page of its records in z-order with the next page's first record, or
// one record whole; read with state, its version and its whole Yjs state
// instead.
type CanvasBoard struct {
	Version string            `json:"version" doc:"A hash of the board's state vector: it changes with every edit"`
	Bounds  *CanvasBounds     `json:"bounds,omitempty" doc:"The box the records fit in; absent on an empty board"`
	Count   int               `json:"count,omitempty" doc:"How many records the board holds"`
	Records []json.RawMessage `json:"records,omitempty" nullable:"false" doc:"A page of the board's records in z-order, each with its id, type and seen; one over the page's budget alone comes cut (cut, id, type, seen and box)"`
	Next    *int              `json:"next,omitempty" doc:"The next page's first record, by its place in z-order; absent after the last page"`
	State   string            `json:"state,omitempty" doc:"With state: the board's whole Yjs state, a base64 V1 update"`
}

// CanvasRead is what a board read asks for: its whole state; one record
// whole (ID); or a page from record From of at most Budget bytes of record
// JSON (0: the rest of the board).
type CanvasRead struct {
	State  bool   `json:"state,omitempty"`
	From   int    `json:"from,omitempty"`
	Budget int    `json:"budget,omitempty"`
	ID     string `json:"id,omitempty"`
}

// CanvasOperation is an edit's identity: collab answers a retry of the same id
// with the first answer, and refuses the id with other ops (request_hash).
type CanvasOperation struct {
	ID          string `json:"id"`
	RequestHash string `json:"request_hash"`
}

// CanvasRecordRef is a record an edit wrote, with its seen now.
type CanvasRecordRef struct {
	ID   string `json:"id"`
	Type string `json:"type"`
	Seen string `json:"seen"`
}

// CanvasBoardEdit is an edit's answer (§6.3): the board's version after it, the
// records it added or changed, and the ids it removed.
type CanvasBoardEdit struct {
	Version string            `json:"version"`
	Records []CanvasRecordRef `json:"records" nullable:"false"`
	Removed []string          `json:"removed" nullable:"false"`
}

// ReadCanvasBoard reads a canvas's board as actorID may (collab checks read
// access), from its live room when one is loaded. An id the board does not
// hold is an EditRefusal not_found.
func (s *Store) ReadCanvasBoard(ctx context.Context, actorID, materialID string, read CanvasRead) (CanvasBoard, error) {
	var out CanvasBoard
	err := s.postDocumentAuthority(ctx, "/internal/boards/read", struct {
		ActorUserID string `json:"actor_user_id"`
		MaterialID  string `json:"material_id"`
		CanvasRead
	}{actorID, materialID, read}, &out)
	return out, err
}

// CheckNewCanvas runs the real workspace writer without creating a material or room.
func (s *Store) CheckNewCanvas(ctx context.Context, ops []map[string]any) error {
	var out struct {
		Valid bool `json:"valid"`
	}
	if err := s.postDocumentAuthority(ctx, "/internal/boards/check", ops, &out); err != nil {
		return err
	}
	if !out.Valid {
		return errors.New("board check returned no verdict")
	}
	return nil
}

// EditCanvasBoard applies ops to a canvas's board as actorID (collab checks
// write access and admits the edit through the room as a person's update),
// all or none.
func (s *Store) EditCanvasBoard(ctx context.Context, actorID, materialID string, op CanvasOperation, ops []map[string]any) (CanvasBoardEdit, error) {
	var out CanvasBoardEdit
	err := s.postDocumentAuthority(ctx, "/internal/boards/edit", map[string]any{
		"actor_user_id": actorID, "material_id": materialID, "operation": op, "ops": ops,
	}, &out)
	if out.Records == nil {
		out.Records = []CanvasRecordRef{}
	}
	if out.Removed == nil {
		out.Removed = []string{}
	}
	return out, err
}

// CanvasArea is a question canvas's answer area: what students answer in and
// the picture shows, 1920 × 1200 board units from its stored top-left corner.
type CanvasArea struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
	W float64 `json:"w"`
	H float64 `json:"h"`
}

// QuestionBoard is a quiz or bank question's canvas as collab reads it (POST
// /internal/boards/question): its answer area, version, bounds and every
// record; after ops also the whole board (Board, board JSON), what they
// wrote (Edited) and its picture (Picture, Done's picture of the board drawn
// by collab's renderer, WebP of at most DrawnPictureBytes; Epo 2026-12-10:
// every agent write redraws); a draw alone answers the picture with the
// board as it is.
type QuestionBoard struct {
	Area    CanvasArea        `json:"area"`
	Version string            `json:"version"`
	Bounds  *CanvasBounds     `json:"bounds,omitempty"`
	Count   int               `json:"count"`
	Records []json.RawMessage `json:"records"`
	Board   json.RawMessage   `json:"board,omitempty"`
	Edited  *CanvasBoardEdit  `json:"edited,omitempty"`
	Picture []byte            `json:"picture,omitempty"`
	Width   int               `json:"width,omitempty"`
	Height  int               `json:"height,omitempty"`
}

// PictureRefused is the code of collab's refusal of a board its renderer
// cannot draw (board_agent PICTURE_REFUSED): something on it the renderer
// does not draw, or a picture past DrawnPictureBytes even lossy. Its message
// is the renderer's.
const PictureRefused agenttools.ErrorCode = "picture_refused"

// ReadQuestionBoard reads a question canvas's board (board JSON). The caller
// has admitted the reader to the quiz or bank: collab checks nothing.
func (s *Store) ReadQuestionBoard(ctx context.Context, board json.RawMessage) (QuestionBoard, error) {
	var out QuestionBoard
	err := s.postDocumentAuthority(ctx, "/internal/boards/question", map[string]any{"board": board}, &out)
	return out, err
}

// QuestionCanvasImage is the picture beside board in the question that names
// it (questions.DrawnImage), read from the board's owner: its quiz as the live
// room projects it, its bank question or its assignment's frozen questions;
// "" when none names it. The caller admitted the read.
func (s *Store) QuestionCanvasImage(ctx context.Context, board EditorAsset) (string, error) {
	var raw []byte
	var err error
	switch {
	case board.BankQuestionID != "":
		err = s.pool.QueryRow(ctx, `SELECT jsonb_build_array(question) FROM item_bank_questions WHERE id=$1`,
			board.BankQuestionID).Scan(&raw)
	case board.AssignmentID != "":
		err = s.pool.QueryRow(ctx, `SELECT questions FROM assignments WHERE id=$1`, board.AssignmentID).Scan(&raw)
	case board.MaterialID != "":
		if _, err = s.ProjectLiveNote(ctx, board.MaterialID); err != nil {
			return "", err
		}
		var quiz Quiz
		quiz, err = s.GetQuiz(ctx, board.MaterialID)
		raw = quiz.Questions
	}
	if isNoRows(err) || errors.Is(err, ErrNotFound) || (err == nil && len(raw) == 0) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	var list []map[string]any
	if err := json.Unmarshal(raw, &list); err != nil {
		return "", err
	}
	for _, q := range list {
		if image := questions.DrawnImage(q, board.ID); image != "" {
			return image, nil
		}
	}
	return "", nil
}

// EditQuestionBoard applies agent ops to a question canvas's board, or a new
// board when board is nil, under the question board's rules: its kinds, and
// everything written inside the answer area; and draws the board's picture
// with images, the files of the pictures it may hold by their id on the
// board (boardpictures.Files), one missing drawn as missing. A refused op is
// an EditRefusal, and a board the renderer refuses one coded PictureRefused.
// Nothing is stored: the caller stores Board and Picture.
func (s *Store) EditQuestionBoard(ctx context.Context, board json.RawMessage, ops []map[string]any, images map[string][]byte) (QuestionBoard, error) {
	body := map[string]any{"ops": ops}
	if board != nil {
		body["board"] = board
	}
	if len(images) > 0 {
		body["images"] = images
	}
	var out QuestionBoard
	err := s.postDocumentAuthority(ctx, "/internal/boards/question", body, &out)
	if err == nil && (out.Board == nil || out.Edited == nil || out.Picture == nil) {
		err = errors.New("question board edit answered no board or picture")
	}
	return out, err
}

// DrawQuestionBoard draws a question canvas's picture of its board (board
// JSON) as it is (publishing draws one whose file is gone,
// todo-canvas-picture-renderer.md §13.6), with images as EditQuestionBoard
// takes them. A board the renderer refuses is an EditRefusal coded
// PictureRefused.
func (s *Store) DrawQuestionBoard(ctx context.Context, board json.RawMessage, images map[string][]byte) ([]byte, error) {
	return s.DrawCanvasPreview(ctx, board, images, false)
}

// DrawCanvasPreview can use a half-size frame for a quick visual check.
func (s *Store) DrawCanvasPreview(ctx context.Context, board json.RawMessage, images map[string][]byte, small bool) ([]byte, error) {
	body := map[string]any{"board": board, "picture": true}
	if small {
		body["small"] = true
	}
	if len(images) > 0 {
		body["images"] = images
	}
	var out QuestionBoard
	err := s.postDocumentAuthority(ctx, "/internal/boards/question", body, &out)
	if err == nil && out.Picture == nil {
		err = errors.New("question board draw answered no picture")
	}
	return out.Picture, err
}

// CanvasPreview is an ephemeral crop prepared from one authorized, live
// snapshot. Board is sent only to the drawer and is never stored.
type CanvasPreview struct {
	Version string          `json:"version"`
	Board   json.RawMessage `json:"board"`
	Area    CanvasArea      `json:"area"`
	Images  []string        `json:"images"`
	Omitted []string        `json:"omitted"`
}

func (s *Store) ReadCanvasPreview(ctx context.Context, actorID, materialID string, at [2]int64) (CanvasPreview, error) {
	var out CanvasPreview
	err := s.postDocumentAuthority(ctx, "/internal/boards/read", map[string]any{
		"actor_user_id": actorID, "material_id": materialID, "preview": at,
	}, &out)
	if err == nil && (len(out.Board) == 0 || out.Version == "") {
		return out, errors.New("canvas preview returned no board or version")
	}
	return out, err
}
