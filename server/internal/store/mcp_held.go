package store

import (
	"context"
	"slices"
)

// What an MCP read holds back from a class's member (Epo 2026-12-02); staff
// (the class's owner and editor members) are never held.

// mcpLiveQuizSQL holds for assignment a when it is a graded quiz live for
// user $1 ("either case it shouldnt be allowed"): marked and published,
// given to them as a viewer member of its class, and an attempt of theirs
// runs or it is open and they have submitted none.
var mcpLiveQuizSQL = `a.kind='marked' AND NOT a.draft
	AND EXISTS (SELECT 1 FROM workspace_members wm JOIN workspaces aw ON aw.id=wm.workspace_id
		WHERE wm.workspace_id=a.workspace_id AND wm.user_id=$1 AND wm.role='viewer' AND ` + givenSQL + `)
	AND (EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=a.id AND t.user_id=$1 AND t.submitted_at IS NULL)
		OR (NOT ` + assignmentClosedSQL("now()") + `
			AND NOT EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=a.id AND t.user_id=$1 AND t.submitted_at IS NOT NULL)))`

// mcpReleasedSQL holds for assignment a once a member's agent may read their
// own submitted work on it ("yea sure on the rule"): it has closed, its
// grades show (automatic, or manual and released) and, for a graded quiz,
// Show answers is not Never.
var mcpReleasedSQL = assignmentClosedSQL("now()") + ` AND NOT (a.grades_shown='manual' AND a.grades_released_at IS NULL)
	AND (a.kind<>'marked' OR a.answers_shown<>'never')`

// mcpHeldIDsSQL picks the ids among $2 that an MCP read refuses user $1, each
// with whether it is live. Live: a graded quiz live for them, or what belongs
// to it (its own quiz; its question paper, the one file a graded quiz
// attaches; each film its questions show, in Files or not, Epo 2026-12-23; an
// attempt of theirs; a file they uploaded as answers). Not live: their own
// submitted work (an attempt, a paper's file, a hand-in's file) on an
// assignment not released yet (mcpReleasedSQL), unless they are its class's
// staff.
var mcpHeldIDsSQL = `WITH hits AS (
		SELECT a.id AS item, a.id AS assignment FROM assignments a WHERE a.id = ANY($2)
		UNION ALL SELECT t.id, t.assignment_id FROM attempts t
			WHERE t.id = ANY($2) AND t.user_id=$1 AND t.assignment_id IS NOT NULL
		UNION ALL SELECT m.id, m.assignment_id FROM materials m WHERE m.id = ANY($2) AND m.assignment_id IS NOT NULL
		UNION ALL SELECT af.file_id, af.assignment_id FROM assignment_files af WHERE af.file_id = ANY($2)
		UNION ALL SELECT f.id, a.id FROM files f
			JOIN assignments a ON a.workspace_id=f.workspace_id AND strpos(a.questions::text, f.id)>0
			WHERE f.id = ANY($2) AND f.kind='film'
		UNION ALL SELECT f.id, t.assignment_id FROM files f JOIN attempts t ON t.id=f.attempt_id AND t.user_id=$1
			WHERE f.id = ANY($2)),
	own AS (
		SELECT t.id AS item, t.assignment_id AS assignment FROM attempts t
			WHERE t.id = ANY($2) AND t.user_id=$1 AND t.assignment_id IS NOT NULL
		UNION ALL SELECT f.id, t.assignment_id FROM files f JOIN attempts t ON t.id=f.attempt_id AND t.user_id=$1
			WHERE f.id = ANY($2) AND t.assignment_id IS NOT NULL
		UNION ALL SELECT f.id, f.hand_in_assignment_id FROM files f
			WHERE f.id = ANY($2) AND f.user_id=$1 AND f.hand_in_assignment_id IS NOT NULL)
	SELECT h.item, true FROM hits h JOIN assignments a ON a.id=h.assignment WHERE ` + mcpLiveQuizSQL + `
	UNION
	SELECT o.item, false FROM own o JOIN assignments a ON a.id=o.assignment JOIN workspaces aw ON aw.id=a.workspace_id
		WHERE aw.user_id<>$1 AND NOT EXISTS (SELECT 1 FROM workspace_members wm
			WHERE wm.workspace_id=a.workspace_id AND wm.user_id=$1 AND wm.role IN ('owner', 'editor'))
		AND NOT (` + mcpReleasedSQL + `)`

// MCPHeld names the ids an MCP tool refuses to read for a user.
type MCPHeld struct {
	// Live are a graded quiz live for them and what belongs to it.
	Live []string
	// Unreleased are their own submitted work whose assignment has not
	// closed with its grades and answers shown; an id also live is in Live.
	Unreleased []string
}

// Any says whether anything is held.
func (h MCPHeld) Any() bool {
	return len(h.Live) > 0 || len(h.Unreleased) > 0
}

// Has says whether id is held.
func (h MCPHeld) Has(id string) bool {
	return slices.Contains(h.Live, id) || slices.Contains(h.Unreleased, id)
}

// MCPHeldIDs names which of ids (assignments, attempts, files or materials)
// an MCP tool refuses to read for userID. It admits nothing: the routes
// check the rest.
func (s *Store) MCPHeldIDs(ctx context.Context, userID string, ids []string) (MCPHeld, error) {
	var held MCPHeld
	if len(ids) == 0 {
		return held, nil
	}
	rows, err := s.pool.Query(ctx, mcpHeldIDsSQL, userID, ids)
	if err != nil {
		return held, err
	}
	defer rows.Close()
	unreleased := []string{}
	for rows.Next() {
		var id string
		var live bool
		if err := rows.Scan(&id, &live); err != nil {
			return held, err
		}
		if live {
			held.Live = append(held.Live, id)
		} else {
			unreleased = append(unreleased, id)
		}
	}
	if err := rows.Err(); err != nil {
		return held, err
	}
	for _, id := range unreleased {
		if !slices.Contains(held.Live, id) {
			held.Unreleased = append(held.Unreleased, id)
		}
	}
	slices.Sort(held.Live)
	slices.Sort(held.Unreleased)
	return held, nil
}

// MCPReleased names which of assignment ids have released a member's own
// work to their agent (mcpReleasedSQL), so their marks show beside it.
func (s *Store) MCPReleased(ctx context.Context, ids []string) (map[string]bool, error) {
	released := map[string]bool{}
	if len(ids) == 0 {
		return released, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT a.id FROM assignments a WHERE a.id = ANY($1) AND `+mcpReleasedSQL, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		released[id] = true
	}
	return released, rows.Err()
}

// MCPSubmissionFile is a paper's or hand-in's file as download_file names
// it, with the class it was handed in to.
type MCPSubmissionFile struct {
	Name, Kind, SHA256, WorkspaceID string
	SizeBytes                       int64
}

// MCPSubmissionFile reads fileID of attempt ownerID's paper (paper) or of
// assignment ownerID's hand-in, once the submission's link route admitted
// the read: it admits nothing itself.
func (s *Store) MCPSubmissionFile(ctx context.Context, fileID, ownerID string, paper bool) (MCPSubmissionFile, error) {
	var f MCPSubmissionFile
	err := s.pool.QueryRow(ctx, `SELECT f.name, f.kind, f.size_bytes, COALESCE(f.source_sha256, ''), a.workspace_id
		FROM files f
		LEFT JOIN attempts t ON t.id=f.attempt_id
		JOIN assignments a ON a.id=COALESCE(t.assignment_id, f.hand_in_assignment_id)
		WHERE f.id=$1 AND CASE WHEN $3 THEN f.attempt_id=$2 ELSE f.hand_in_assignment_id=$2 END`,
		fileID, ownerID, paper).Scan(&f.Name, &f.Kind, &f.SizeBytes, &f.SHA256, &f.WorkspaceID)
	if isNoRows(err) {
		return f, ErrNotFound
	}
	return f, err
}

// MCPPaperFile is one file of a member's paper: its attempt and its name.
type MCPPaperFile struct {
	AttemptID string `json:"attemptId"`
	ID        string `json:"id"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
}

// MCPPaperFiles are userID's own paper files on assignmentID, each with its
// attempt, in the order handed in: the ids a member's get_assignment names
// before their work is released (Epo 2026-12-02).
func (s *Store) MCPPaperFiles(ctx context.Context, userID, assignmentID string) ([]MCPPaperFile, error) {
	rows, err := s.pool.Query(ctx, `SELECT t.id, f.id, f.name, f.kind FROM attempts t JOIN files f ON f.attempt_id=t.id
		WHERE t.assignment_id=$1 AND t.user_id=$2 AND t.paper IS NOT NULL
		ORDER BY t.started_at, f.submission_position, f.id`, assignmentID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MCPPaperFile{}
	for rows.Next() {
		var f MCPPaperFile
		if err := rows.Scan(&f.AttemptID, &f.ID, &f.Name, &f.Kind); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}
