package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"io"
	"net/http"
	"reflect"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

type replaceBlockCommand struct {
	ExpectedRevision *int64         `json:"expectedRevision,omitempty"`
	Type             string         `json:"type"`
	ActorUserID      string         `json:"actorUserId"`
	MaterialID       string         `json:"materialId"`
	Room             string         `json:"room"`
	ExpectedBlock    map[string]any `json:"expectedBlock"`
	ReplacementBlock map[string]any `json:"replacementBlock"`
}

func (s *Store) materialYjsInitialized(ctx context.Context, materialID string) (bool, error) {
	var initialized bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(
		SELECT 1 FROM material_yjs_documents WHERE material_id=$1
	)`, materialID).Scan(&initialized)
	return initialized, err
}

func changedStableBlock(current, desired materialdoc.Envelope) (map[string]any, map[string]any, error) {
	currentByID := make(map[string]map[string]any, len(current.Value))
	for _, block := range current.Value {
		id, _ := block["id"].(string)
		if id == "" {
			return nil, nil, fmt.Errorf("%w: current block requires a stable id", materialdoc.ErrInvalid)
		}
		currentByID[id] = block
	}
	var before, after map[string]any
	for _, block := range desired.Value {
		id, _ := block["id"].(string)
		existing := currentByID[id]
		if existing == nil {
			return nil, nil, fmt.Errorf("%w: content commands cannot insert top-level blocks", materialdoc.ErrInvalid)
		}
		delete(currentByID, id)
		if reflect.DeepEqual(existing, block) {
			continue
		}
		if before != nil {
			return nil, nil, fmt.Errorf("%w: content command must target one stable block", materialdoc.ErrInvalid)
		}
		if existing["type"] != block["type"] {
			return nil, nil, fmt.Errorf("%w: content command cannot change block type", materialdoc.ErrInvalid)
		}
		before, after = existing, block
	}
	if len(currentByID) != 0 {
		return nil, nil, fmt.Errorf("%w: content commands cannot delete top-level blocks", materialdoc.ErrInvalid)
	}
	return before, after, nil
}

// applyAuthoritativeContentCommand replaces one stable top-level custom block
// in the authoritative Y.Doc. When collaboration is configured, opening the
// direct command connection also bootstraps a missing Y.Doc from the current
// SQL projection before applying the command.
func (s *Store) applyAuthoritativeContentCommand(
	ctx context.Context,
	materialID, actorUserID, currentRaw, desiredRaw string,
	expectedRevision *int64,
) (bool, error) {
	initialized, err := s.materialYjsInitialized(ctx, materialID)
	if err != nil {
		return false, err
	}
	if s.collaborationURL == "" || s.collaborationSecret == "" {
		if initialized {
			return true, ErrAuthorityUnavailable
		}
		// Tests and explicitly collaboration-free deployments retain the SQL
		// bootstrap path. Production commands go through the configured collaboration server.
		return false, nil
	}
	current, err := materialdoc.Parse(currentRaw)
	if err != nil {
		return true, err
	}
	desired, err := materialdoc.Parse(desiredRaw)
	if err != nil {
		return true, err
	}
	expectedBlock, replacementBlock, err := changedStableBlock(current, desired)
	if err != nil {
		return true, err
	}
	if expectedBlock == nil && expectedRevision == nil {
		return true, nil
	}
	if expectedBlock == nil {
		if len(current.Value) != 1 {
			return true, ErrConflict
		}
		expectedBlock, replacementBlock = current.Value[0], desired.Value[0]
	}
	if actorUserID == "" {
		if err := s.pool.QueryRow(ctx, `SELECT owner_user_id FROM materials WHERE id=$1 AND trashed_at IS NULL`,
			materialID).Scan(&actorUserID); err != nil {
			if isNoRows(err) {
				return true, ErrNotFound
			}
			return true, err
		}
	}
	roomForCommand, err := s.MaterialRoom(ctx, materialID)
	if err != nil {
		return true, err
	}
	body, err := json.Marshal(replaceBlockCommand{
		ExpectedRevision: expectedRevision,
		Type:             "replace-block", MaterialID: materialID,
		ActorUserID:   actorUserID,
		Room:          roomForCommand,
		ExpectedBlock: expectedBlock, ReplacementBlock: replacementBlock,
	})
	if err != nil {
		return true, err
	}
	req, err := http.NewRequestWithContext(
		ctx, http.MethodPost, s.collaborationURL+"/internal/commands", bytes.NewReader(body),
	)
	if err != nil {
		return true, err
	}
	obs.Inject(ctx, req)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Collaboration-Secret", s.collaborationSecret)
	response, err := s.collaborationHTTP.Do(req)
	if err != nil {
		return true, fmt.Errorf("%w: %v", ErrAuthorityUnavailable, err)
	}
	defer response.Body.Close()
	responseBody, _ := io.ReadAll(io.LimitReader(response.Body, 4096))
	switch response.StatusCode {
	case http.StatusOK:
		return true, nil
	case http.StatusConflict:
		return true, ErrConflict
	case http.StatusRequestEntityTooLarge:
		// The change's update is over the collaboration server's 8 MiB cap
		// (Epo 2026-10-18): refused before anything applied.
		return true, fmt.Errorf("%w: the change is over the 8 MiB update cap", materialdoc.ErrLimitExceeded)
	default:
		message := string(responseBody)
		if message == "" {
			message = response.Status
		}
		var refusal struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(responseBody, &refusal)
		// The edit applied and only its projection was refused, the material
		// having gone to Trash meanwhile: the edit is answered as applied, its
		// projection waiting for a restore (Q784 A).
		if inTrashRefusal(response, refusal.Code, refusal.Message) {
			return true, nil
		}
		// Memory admission refused the command's build: nothing applied, an
		// expected outcome answered as the authority unavailable
		// (todo-collab-memory.md).
		if response.StatusCode == http.StatusServiceUnavailable && refusal.Code == "collaboration_busy" {
			return true, obs.ExpectedError(fmt.Errorf("%w: %s", ErrAuthorityUnavailable, refusal.Message))
		}
		return true, authorityFailure(response, refusal.Code, message)
	}
}

func isAuthorityUnavailable(err error) bool {
	return errors.Is(err, ErrAuthorityUnavailable)
}
