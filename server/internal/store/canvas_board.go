package store

import (
	"context"
	"encoding/json"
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
