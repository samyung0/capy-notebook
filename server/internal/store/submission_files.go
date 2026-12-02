package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"time"
)

// Submission files (Epo 2026-12-02, mock 6f3U59xudsECtC9omSL56c S1): a
// class's submissions with uploaded files, on its Assignments page's
// Submission files tab, grouped by assignment: a paper answer's pages and an
// Assignment's submitted hand-in files; typed and drawn answers stay in
// Grading. Staff see every member's and alone delete a whole submission's
// files, into a trash no page lists, where support can restore them for 30
// days before the trash sweep purges them; a member sees their own.

// ErrPaperReading refuses deleting a paper's files while the read still
// needs them, a failed read waiting to be read again included.
var ErrPaperReading = fmt.Errorf("%w: this paper hasn't been read yet", ErrConflict)

// Submission is one member's submitted uploads for one assignment, in their
// order, as the submission file viewer takes them.
type Submission struct {
	AssignmentID    string `json:"assignmentId"`
	AssignmentTitle string `json:"assignmentTitle"`
	// AssignmentBytes is the bytes of every listed submission for the
	// assignment, its group's size.
	AssignmentBytes int64 `json:"assignmentBytes"`
	// Graded: staff mark its files, as Grading does (a graded quiz, or an
	// Assignment graded on points).
	Graded     bool   `json:"graded"`
	MemberID   string `json:"memberId"`
	MemberName string `json:"memberName"`
	// AttemptID names a paper answer's attempt; a hand-in has none.
	AttemptID   string      `json:"attemptId,omitempty"`
	SubmittedAt time.Time   `json:"submittedAt"`
	SizeBytes   int64       `json:"sizeBytes"`
	Files       []PaperFile `json:"files" nullable:"false"`
}

// SubmissionOption is a filter's choice: an assignment or a member.
type SubmissionOption struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type SubmissionPage struct {
	Items      []Submission `json:"items" nullable:"false"`
	NextCursor string       `json:"nextCursor,omitempty"`
	// The first page's filter choices, unfiltered: the assignments with
	// files, and for staff the members with files.
	Assignments []SubmissionOption `json:"assignments,omitempty"`
	Members     []SubmissionOption `json:"members,omitempty"`
}

type SubmissionFilter struct {
	AssignmentIDs []string
	MemberIDs     []string
	Limit         int
	Cursor        string
}

// submittedFilesSQL is the class's ($1) submitted, untrashed uploads, all of
// them for staff ($3), else the caller's ($2) own. A member reads that staff
// marked a file only once the grade shows, as the marks themselves.
const submittedFilesSQL = `SELECT f.id, f.name, f.kind, f.size_bytes, f.status, f.revision, f.submission_position AS pos,
		` + paperFileMarkedSQL + ` AND ($3 OR ` + submissionMarksShownSQL + `) AS marked,
		a.id AS assignment_id, a.title, a.kind = 'marked' OR a.points IS NOT NULL AS graded,
		f.user_id, COALESCE(NULLIF(u.name,''), u.id) AS member_name, t.id AS attempt_id, t.submitted_at AS at
	FROM files f JOIN attempts t ON t.id=f.attempt_id JOIN assignments a ON a.id=t.assignment_id JOIN users u ON u.id=f.user_id
	WHERE a.workspace_id=$1 AND t.submitted_at IS NOT NULL AND f.trashed_at IS NULL AND ($3 OR f.user_id=$2)
	UNION ALL
	SELECT f.id, f.name, f.kind, f.size_bytes, f.status, f.revision, f.submission_position,
		` + paperFileMarkedSQL + ` AND ($3 OR ` + submissionMarksShownSQL + `),
		a.id, a.title, a.kind = 'marked' OR a.points IS NOT NULL,
		f.user_id, COALESCE(NULLIF(u.name,''), u.id), NULL, d.done_at
	FROM files f JOIN assignments a ON a.id=f.hand_in_assignment_id
		JOIN assignment_done d ON d.assignment_id=a.id AND d.user_id=f.user_id
		JOIN users u ON u.id=f.user_id LEFT JOIN attempts t ON false
	WHERE a.workspace_id=$1 AND f.trashed_at IS NULL AND ($3 OR f.user_id=$2)`

// submissionsSQL folds the files into one row per submission.
const submissionsSQL = `SELECT f.assignment_id, f.title, f.graded, f.user_id, f.member_name, f.attempt_id, f.at,
		sum(f.size_bytes)::bigint AS size_bytes,
		json_agg(json_build_object('id', f.id, 'name', f.name, 'kind', f.kind, 'sizeBytes', f.size_bytes,
			'status', f.status, 'revision', f.revision, 'marked', f.marked) ORDER BY f.pos, f.id) AS files
	FROM (` + submittedFilesSQL + `) f
	GROUP BY f.assignment_id, f.title, f.graded, f.user_id, f.member_name, f.attempt_id, f.at`

// submissionCursor is the last row's place: its group's newest submission,
// the assignment, its own submission time and member.
type submissionCursor struct {
	GroupAt      time.Time `json:"g"`
	AssignmentID string    `json:"a"`
	At           time.Time `json:"t"`
	MemberID     string    `json:"m"`
}

// ListSubmissions pages through a class's Submission files tab: assignments
// newest submission first, each one's submissions newest first. A link or
// public visitor gets nothing, as on the Assignments tab.
func (s *Store) ListSubmissions(ctx context.Context, userID, wsID string, f SubmissionFilter) (SubmissionPage, error) {
	out := SubmissionPage{Items: []Submission{}}
	kind, member, err := workspaceStanding(ctx, s.pool, userID, wsID)
	if err != nil {
		return out, err
	}
	if kind != WorkspaceClass {
		return out, ErrNotFound
	}
	if member == "" {
		return out, nil
	}
	staff := RoleCanEdit(member)
	if f.Limit <= 0 || f.Limit > listPageMax {
		f.Limit = listPageMax
	}
	args := []any{wsID, userID, staff}
	where := ` WHERE true`
	if len(f.AssignmentIDs) > 0 {
		args = append(args, f.AssignmentIDs)
		where += fmt.Sprintf(` AND s.assignment_id = ANY($%d)`, len(args))
	}
	if len(f.MemberIDs) > 0 {
		args = append(args, f.MemberIDs)
		where += fmt.Sprintf(` AND s.user_id = ANY($%d)`, len(args))
	}
	after := ``
	if f.Cursor != "" {
		raw, err := base64.RawURLEncoding.DecodeString(f.Cursor)
		var c submissionCursor
		if err == nil {
			err = json.Unmarshal(raw, &c)
		}
		if err != nil {
			return out, ErrInvalidCursor
		}
		args = append(args, c.GroupAt, c.AssignmentID, c.At, c.MemberID)
		n := len(args)
		after = fmt.Sprintf(` WHERE (w.group_at, w.assignment_id, w.at, w.user_id) < ($%d, $%d, $%d, $%d)`, n-3, n-2, n-1, n)
	}
	args = append(args, f.Limit+1)
	// The group's size and place come from every filtered submission, before
	// the page's cut.
	rows, err := s.pool.Query(ctx, `SELECT w.assignment_id, w.title, w.group_bytes, w.graded, w.user_id, w.member_name,
			COALESCE(w.attempt_id, ''), w.at, w.size_bytes, w.files, w.group_at
		FROM (SELECT s.*, sum(s.size_bytes) OVER (PARTITION BY s.assignment_id)::bigint AS group_bytes,
				max(s.at) OVER (PARTITION BY s.assignment_id) AS group_at
			FROM (`+submissionsSQL+`) s`+where+`) w`+after+`
		ORDER BY w.group_at DESC, w.assignment_id DESC, w.at DESC, w.user_id DESC`+fmt.Sprintf(` LIMIT $%d`, len(args)), args...)
	if err != nil {
		return out, err
	}
	var groupAts []time.Time
	for rows.Next() {
		var sub Submission
		var files []byte
		var groupAt time.Time
		if err := rows.Scan(&sub.AssignmentID, &sub.AssignmentTitle, &sub.AssignmentBytes, &sub.Graded, &sub.MemberID,
			&sub.MemberName, &sub.AttemptID, &sub.SubmittedAt, &sub.SizeBytes, &files, &groupAt); err != nil {
			rows.Close()
			return out, err
		}
		if err := json.Unmarshal(files, &sub.Files); err != nil {
			rows.Close()
			return out, err
		}
		out.Items = append(out.Items, sub)
		groupAts = append(groupAts, groupAt)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return out, err
	}
	if len(out.Items) > f.Limit {
		out.Items = out.Items[:f.Limit]
		last := out.Items[f.Limit-1]
		raw, err := json.Marshal(submissionCursor{GroupAt: groupAts[f.Limit-1], AssignmentID: last.AssignmentID, At: last.SubmittedAt, MemberID: last.MemberID})
		if err != nil {
			return out, err
		}
		out.NextCursor = base64.RawURLEncoding.EncodeToString(raw)
	}
	if f.Cursor == "" {
		if out.Assignments, err = s.submissionOptions(ctx, `s.assignment_id, s.title`, wsID, userID, staff); err != nil {
			return out, err
		}
		if staff {
			if out.Members, err = s.submissionOptions(ctx, `s.user_id, s.member_name`, wsID, userID, staff); err != nil {
				return out, err
			}
		}
	}
	return out, nil
}

// submissionOptions are the distinct (id, name) pairs cols names among the
// tab's files, A to Z.
func (s *Store) submissionOptions(ctx context.Context, cols, wsID, userID string, staff bool) ([]SubmissionOption, error) {
	rows, err := s.pool.Query(ctx, `SELECT DISTINCT `+cols+` FROM (`+submittedFilesSQL+`) s ORDER BY 2, 1`, wsID, userID, staff)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SubmissionOption{}
	for rows.Next() {
		var o SubmissionOption
		if err := rows.Scan(&o.ID, &o.Name); err != nil {
			return nil, err
		}
		out = append(out, o)
	}
	return out, rows.Err()
}

// TrashSubmission moves every file of a member's submission for an
// assignment into a trash no page lists, for the class's staff alone (Epo
// 2026-12-02, "staff only"; S1, so no page of a paper shifts under its
// parts): they leave Grading and the member's page, stop counting on the
// maker's bill (migration 0203), and the trash sweep purges them after 30
// days unless support restores them. The grade stays. A paper still being
// read is ErrPaperReading; no submitted files, another workspace's
// assignment, or anyone but staff is ErrNotFound.
func (s *Store) TrashSubmission(ctx context.Context, actorID, wsID, assignmentID, memberID string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Staff hold an assignment before its rows, as its bill does.
	var assignmentWS string
	err = tx.QueryRow(ctx, `SELECT workspace_id FROM assignments WHERE id=$1 FOR SHARE`, assignmentID).Scan(&assignmentWS)
	if isNoRows(err) || (err == nil && assignmentWS != wsID) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	staff, err := s.assignmentStaff(ctx, tx, actorID, wsID)
	if err != nil {
		return err
	}
	if !staff {
		return ErrNotFound
	}
	// The member's attempts are held, so none is submitted (and starts its
	// read) between this check and the trash below.
	var reading bool
	if err := tx.QueryRow(ctx, `SELECT COALESCE(bool_or(t.submitted_at IS NOT NULL AND t.paper='reading'), false)
		FROM (SELECT submitted_at, paper FROM attempts WHERE assignment_id=$1 AND user_id=$2 FOR SHARE) t`,
		assignmentID, memberID).Scan(&reading); err != nil {
		return err
	}
	if reading {
		return ErrPaperReading
	}
	tag, err := tx.Exec(ctx, `UPDATE files f SET trashed_at=now(), trashed_by=$3, trash_episode_id=$4,
			purge_after=now() + interval '30 days'
		WHERE f.user_id=$2 AND f.trashed_at IS NULL AND f.submission_position IS NOT NULL AND (
			f.attempt_id IN (SELECT id FROM attempts WHERE assignment_id=$1 AND user_id=$2 AND submitted_at IS NOT NULL)
			OR (f.hand_in_assignment_id=$1
				AND EXISTS (SELECT 1 FROM assignment_done d WHERE d.assignment_id=$1 AND d.user_id=$2)))`,
		assignmentID, memberID, actorID, uid("trash"))
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}
