package store

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// mcpLiveQuizSQL holds for assignment a when it is a graded quiz live for
// user $1 (Epo 2026-12-02, "either case it shouldnt be allowed"): marked and
// published, given to them as a viewer member of its class (staff are not
// held), and an attempt of theirs runs or it is open and they have submitted
// none. Past that the app's own release rules decide what they read.
var mcpLiveQuizSQL = `a.kind='marked' AND NOT a.draft
	AND EXISTS (SELECT 1 FROM workspace_members wm JOIN workspaces aw ON aw.id=wm.workspace_id
		WHERE wm.workspace_id=a.workspace_id AND wm.user_id=$1 AND wm.role='viewer' AND ` + givenSQL + `)
	AND (EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=a.id AND t.user_id=$1 AND t.submitted_at IS NULL)
		OR (NOT ` + assignmentClosedSQL("now()") + `
			AND NOT EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=a.id AND t.user_id=$1 AND t.submitted_at IS NOT NULL)))`

// mcpLiveQuizIDsSQL picks the ids among $2 that are, or belong to, a graded
// quiz live for $1: the assignment itself; an attempt of theirs at it; its
// own quiz; a file or material attached to it (a file quiz's question paper
// among them); a file they uploaded as answers to it.
var mcpLiveQuizIDsSQL = `WITH hits AS (
		SELECT a.id AS item, a.id AS assignment FROM assignments a WHERE a.id = ANY($2)
		UNION ALL SELECT t.id, t.assignment_id FROM attempts t
			WHERE t.id = ANY($2) AND t.user_id=$1 AND t.assignment_id IS NOT NULL
		UNION ALL SELECT m.id, m.assignment_id FROM materials m WHERE m.id = ANY($2) AND m.assignment_id IS NOT NULL
		UNION ALL SELECT af.file_id, af.assignment_id FROM assignment_files af WHERE af.file_id = ANY($2)
		UNION ALL SELECT af.material_id, af.assignment_id FROM assignment_files af WHERE af.material_id = ANY($2)
		UNION ALL SELECT f.id, t.assignment_id FROM files f JOIN attempts t ON t.id=f.attempt_id AND t.user_id=$1
			WHERE f.id = ANY($2))
	SELECT DISTINCT h.item FROM hits h JOIN assignments a ON a.id=h.assignment WHERE ` + mcpLiveQuizSQL

// MCPLiveQuizIDs names which of ids (assignments, attempts, files or
// materials) are or belong to a graded quiz live for userID, which an MCP
// tool refuses to read for them. It admits nothing: the routes check the rest.
func (s *Store) MCPLiveQuizIDs(ctx context.Context, userID string, ids []string) ([]string, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, mcpLiveQuizIDsSQL, userID, ids)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
