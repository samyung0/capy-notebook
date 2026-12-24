package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/review"
)

// assignmentQuestions is a multiple choice, a short answer and an open part.
const assignmentQuestions = `[
 {"id":"q1","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]},
 {"id":"q2","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p2","blocks":[{"type":"text","text":"Name it"}],"answer":{"type":"short","accepted":["osmosis"]},"marks":2,"solution":[]}]},
 {"id":"q3","stem":[],"layout":"paper","labels":"letters","parts":[{"id":"p3","blocks":[{"type":"text","text":"Explain"}],"answer":{"type":"open","accepted":[]},"marks":3,"markscheme":[{"text":"Names the membrane","marks":2},{"text":"Says dilute","marks":1}],"solution":[]}]}
]`

func frozenFixture(t *testing.T) []map[string]any {
	t.Helper()
	var qs []map[string]any
	if err := json.Unmarshal([]byte(assignmentQuestions), &qs); err != nil {
		t.Fatal(err)
	}
	return qs
}

// TestGradeAttemptMarksClosedPartsAndHoldsOpenOnes: closed parts are scored, an
// answered open part waits with no marks and no model, a blank one scores 0.
func TestGradeAttemptMarksClosedPartsAndHoldsOpenOnes(t *testing.T) {
	graded, given := gradeAttempt(frozenFixture(t), map[string]any{
		"p1": []any{float64(1)}, "p2": "Osmosis", "p3": "Water moves in", "unknown": "dropped",
	})
	if _, ok := given["unknown"]; ok {
		t.Fatal("kept an answer to a part the copy does not have")
	}
	correct, total, waitingMarks, waitingAnswers := attemptTotals(graded)
	if correct != 3 || total != 6 || waitingMarks != 3 || waitingAnswers != 1 {
		t.Fatalf("totals = %v of %v, waiting %v in %d answers", correct, total, waitingMarks, waitingAnswers)
	}
	open := graded[2]["parts"].([]any)[0].(map[string]any)
	if open["pending"] != true || open["itemAwards"] != nil {
		t.Fatalf("an answered open part = %v", open)
	}

	blank, _ := gradeAttempt(frozenFixture(t), map[string]any{"p3": "   "})
	if _, _, _, waiting := attemptTotals(blank); waiting != 0 {
		t.Fatal("a blank open answer waits for the owner")
	}
}

// TestApplyPartMarks: the owner's marks clear the wait, in tenths up to the
// marks, and a closed part's mark changes too.
func TestApplyPartMarks(t *testing.T) {
	graded, _ := gradeAttempt(frozenFixture(t), map[string]any{"p1": []any{float64(0)}, "p3": "Water moves in"})
	now := time.Now()
	open := graded[2]
	changed, err := applyPartMarks(open, []AssignmentPartMark{{PartID: "p3", Items: []float64{1.2, 0.3}}}, "owner", now)
	if err != nil || !changed["p3"] || questionWaiting(open) {
		t.Fatalf("changed %v, waiting %v, err %v", changed, questionWaiting(open), err)
	}
	if awarded, _ := questionMarks(open); awarded != 1.5 {
		t.Fatalf("open part awarded %v", awarded)
	}
	mark := 1.0
	changed, err = applyPartMarks(graded[0], []AssignmentPartMark{{PartID: "p1", Mark: &mark}}, "owner", now)
	if err != nil || !changed["p1"] {
		t.Fatalf("closed part: changed %v, err %v", changed, err)
	}
	if awarded, _ := questionMarks(graded[0]); awarded != 1 {
		t.Fatalf("closed part awarded %v", awarded)
	}
	for _, bad := range []AssignmentPartMark{
		{PartID: "p3", Items: []float64{3, 0}},
		{PartID: "p3", Items: []float64{0.25, 0}}, // two decimal places
		{PartID: "p3", Items: []float64{1}},
		{PartID: "missing", Items: []float64{1, 1}},
	} {
		var input *AssignmentInputError
		if _, err := applyPartMarks(open, []AssignmentPartMark{bad}, "owner", now); !errors.As(err, &input) {
			t.Fatalf("mark %+v: err = %v", bad, err)
		}
	}
	// A mark out of range names its part and what it is out of.
	over := 2.0
	for _, c := range []struct {
		question map[string]any
		mark     AssignmentPartMark
		want     string
	}{
		{open, AssignmentPartMark{PartID: "p3", Items: []float64{3, 0}}, "part p3: marking point 1 is 0 to 2 with at most one decimal place"},
		{graded[0], AssignmentPartMark{PartID: "p1", Mark: &over}, "part p1: a mark is 0 to 1 with at most one decimal place"},
	} {
		if _, err := applyPartMarks(c.question, []AssignmentPartMark{c.mark}, "owner", now); err == nil || err.Error() != c.want {
			t.Fatalf("mark %+v: err = %v", c.mark, err)
		}
	}
}

// TestGradedWithoutKeys: with Show answers off, a member gets marks and comments
// and no keys, marking points or worked solutions.
func TestGradedWithoutKeys(t *testing.T) {
	graded, _ := gradeAttempt(frozenFixture(t), map[string]any{"p1": []any{float64(1)}, "p3": "x"})
	graded[0]["comment"] = "Well done"
	without, err := gradedWithoutKeys(graded, false, "at_1")
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(without)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	for _, leak := range []string{"correct", "accepted", "markscheme", "Names the membrane", "solution"} {
		if strings.Contains(text, leak) {
			t.Fatalf("%q reached a member: %s", leak, text)
		}
	}
	if !strings.Contains(text, "Well done") || !strings.Contains(text, `"awarded":1`) || !strings.Contains(text, `"pending":true`) {
		t.Fatalf("marks or comment missing: %s", text)
	}
}

func TestShuffledQuestionsKeepAnAttemptsOrder(t *testing.T) {
	qs := frozenFixture(t)
	first, second := shuffledQuestions("at_1", qs), shuffledQuestions("at_1", qs)
	for i := range first {
		if first[i]["id"] != second[i]["id"] {
			t.Fatal("an attempt's order changed between reads")
		}
	}
}

// TestQuestionReports: answer frequencies, common wrong answers and marking
// points; percent and average from the marked answers alone.
func TestQuestionReports(t *testing.T) {
	var attempts []reportAttempt
	for i, answers := range []map[string]any{
		{"p1": []any{float64(1)}, "p2": "Osmosis", "p3": "a"},
		{"p1": []any{float64(1)}, "p2": "diffusion", "p3": "b"},
		{"p1": []any{float64(0)}, "p2": "Diffusion "},
		{"p1": []any{float64(1)}, "p2": "osmosis"},
	} {
		graded, given := gradeAttempt(frozenFixture(t), answers)
		byID := map[string]map[string]any{}
		for _, q := range graded {
			byID[q["id"].(string)] = q
		}
		attempts = append(attempts, reportAttempt{id: "at" + string(rune('a'+i)), userID: "u" + string(rune('a'+i)), answers: given, graded: byID})
	}
	// One of the two open answers is marked.
	open := attempts[0].graded["q3"]
	if _, err := applyPartMarks(open, []AssignmentPartMark{{PartID: "p3", Items: []float64{2, 0}}}, "owner", time.Now()); err != nil {
		t.Fatal(err)
	}
	// As the report reads it back from the database.
	raw, err := json.Marshal(open)
	if err != nil {
		t.Fatal(err)
	}
	var stored map[string]any
	if err := json.Unmarshal(raw, &stored); err != nil {
		t.Fatal(err)
	}
	attempts[0].graded["q3"] = stored
	reports, rows := questionReports(frozenFixture(t), attempts, nil)
	if got := reports[0].Parts[0].Options; got[0] != 1 || got[1] != 3 {
		t.Fatalf("options = %v", got)
	}
	if wrong := reports[1].Parts[0].WrongAnswers; len(wrong) != 1 || wrong[0].Text != "diffusion" || wrong[0].Count != 2 {
		t.Fatalf("wrong answers = %+v", wrong)
	}
	items := reports[2].Parts[0].Items
	if items[0].Awarded != 1 || items[1].Awarded != 0 {
		t.Fatalf("marking points = %+v", items)
	}
	// Every part's average is in marks (Epo 2026-11-22): a closed one-mark part
	// right three times in four averages 0.75.
	if p := reports[0].Parts[0].Average; p == nil || *p != 0.75 {
		t.Fatalf("part average = %v", p)
	}
	// The waiting open answer is left out of the average; the two blanks are
	// marked zeros: (2 + 0 + 0) / 3.
	if a := reports[2].Parts[0].Average; a == nil || *a != 2.0/3 {
		t.Fatalf("part average = %v", a)
	}
	waiting := 0
	for _, row := range rows {
		if row.Waiting {
			waiting++
		}
	}
	// A row for every answer, closed questions' too (Epo 2026-11-19).
	if len(rows) != 12 || waiting != 1 {
		t.Fatalf("answer rows = %+v", rows)
	}

}

// TestCheckLatePolicy: the form takes what the dialog offers.
func TestCheckLatePolicy(t *testing.T) {
	due := time.Now()
	points := 20
	marked := AssignmentForm{Kind: AssignmentMarked, DueAt: &due}
	for _, form := range []func(f *AssignmentForm){
		func(f *AssignmentForm) {},
		func(f *AssignmentForm) { f.NoLate = true },
		// A graded Assignment's grade takes the penalty too (Epo 2026-11-14).
		func(f *AssignmentForm) { f.LatePenaltyPct, f.Kind, f.Points = 20, AssignmentUnmarked, &points },
		func(f *AssignmentForm) { f.LatePenaltyPct = 20 },
		func(f *AssignmentForm) { f.LatePenaltyPct = 50 },
		func(f *AssignmentForm) { f.NoLate, f.Kind = true, AssignmentUnmarked },
	} {
		f := marked
		form(&f)
		if err := checkLatePolicy(f); err != nil {
			t.Fatalf("%+v: %v", f, err)
		}
	}
	for _, form := range []func(f *AssignmentForm){
		func(f *AssignmentForm) { f.LatePenaltyPct = 30 },
		func(f *AssignmentForm) { f.NoLate, f.LatePenaltyPct = true, 20 },
		func(f *AssignmentForm) { f.NoLate, f.DueAt = true, nil },
		func(f *AssignmentForm) { f.LatePenaltyPct, f.DueAt = 20, nil },
		func(f *AssignmentForm) { f.LatePenaltyPct, f.Kind = 20, AssignmentUnmarked },
	} {
		f := marked
		form(&f)
		var input *AssignmentInputError
		if err := checkLatePolicy(f); !errors.As(err, &input) {
			t.Fatalf("%+v: err = %v", f, err)
		}
	}
}

// TestAssignmentClosing: a due date closes only under No late submissions, and
// only that makes nothing late.
func TestAssignmentClosing(t *testing.T) {
	now := time.Now()
	past, future, earlier := now.Add(-time.Hour), now.Add(time.Hour), now.Add(-2*time.Hour)
	if assignmentClosedAt(false, &past, nil, now) != nil {
		t.Fatal("a due date closed it with late work open")
	}
	if at := assignmentClosedAt(true, &past, nil, now); at == nil || !at.Equal(past) {
		t.Fatalf("No late submissions past due = %v", at)
	}
	if assignmentClosedAt(true, &future, nil, now) != nil {
		t.Fatal("closed before its due date")
	}
	if at := assignmentClosedAt(false, &past, &earlier, now); at == nil || !at.Equal(earlier) {
		t.Fatalf("closed by hand = %v", at)
	}
	if at := assignmentClosedAt(true, &past, &earlier, now); at == nil || !at.Equal(earlier) {
		t.Fatalf("closed by hand before its due date = %v", at)
	}
	if !assignmentLate(false, &past, now) || assignmentLate(true, &past, now) || assignmentLate(false, nil, now) {
		t.Fatal("late is after the due date, unless nothing late is taken")
	}
}

func TestPenalisedMark(t *testing.T) {
	for _, c := range []struct {
		correct float64
		pct     int
		want    float64
	}{{30, 20, 24}, {30, 50, 15}, {30, 0, 30}, {2.5, 20, 2}, {0, 50, 0}, {3.5, 50, 1.75}} {
		if got := penalisedMark(c.correct, c.pct); got != c.want {
			t.Fatalf("penalisedMark(%v, %d) = %v, want %v", c.correct, c.pct, got, c.want)
		}
	}
	if penaltyFor(false, 50) != 0 || penaltyFor(true, 50) != 50 {
		t.Fatal("only late work loses marks")
	}
}

type assignmentFixture struct {
	studyFixture
	editor, viewer, other string
	quiz                  Quiz
}

func (f assignmentFixture) snapshot(qs []map[string]any) AssignmentQuiz {
	return AssignmentQuiz{Questions: qs, Revision: f.quiz.Revision}
}

func newAssignmentFixture(t *testing.T, label string) assignmentFixture {
	t.Helper()
	f := newStudyFixture(t, label)
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, label+"-editor")
	viewer := newBlobTestUser(t, f.s, label+"-viewer")
	other := newBlobTestUser(t, f.s, label+"-other")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role)
		VALUES ($1,$2,'editor'), ($1,$3,'viewer'), ($1,$4,'viewer')`, f.ws.ID, editor, viewer, other); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(assignmentQuestions), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	return assignmentFixture{f, editor, viewer, other, quiz}
}

// everyAssignment is one page holding every assignment a test makes.
var everyAssignment = AssignmentListParams{Closed: true, Done: true, Limit: 100}

// The list pages in SQL (Epo 2026-11-13): open ones by due date, then closed
// ones; Closed and Done keep those out until asked for; a topic or a kind keeps
// only its own; the cursor goes on where the page stopped.
func TestAssignmentListPages(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-pages")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	add := func(title string, due time.Duration) string {
		form := f.form(t, now.Add(due))
		form.Title = title
		a, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
		if err != nil {
			t.Fatal(err)
		}
		return a.ID
	}
	add("Later", 48*time.Hour)
	soon := add("Soon", 24*time.Hour)
	shut := add("Shut", 72*time.Hour)
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, shut, true, now); err != nil {
		t.Fatal(err)
	}
	titles := func(l AssignmentList) []string {
		var out []string
		for _, a := range l.Items {
			out = append(out, a.Title)
		}
		return out
	}
	open, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Done: true, Limit: 10})
	if err != nil || !slices.Equal(titles(open), []string{"Soon", "Later"}) || open.NextCursor != "" {
		t.Fatalf("open = %v (%q), err %v", titles(open), open.NextCursor, err)
	}
	first, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Closed: true, Done: true, Limit: 2})
	if err != nil || !slices.Equal(titles(first), []string{"Soon", "Later"}) || first.NextCursor != "2" {
		t.Fatalf("first page = %v (%q), err %v", titles(first), first.NextCursor, err)
	}
	rest, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Closed: true, Done: true, Offset: 2, Limit: 2})
	if err != nil || !slices.Equal(titles(rest), []string{"Shut"}) || rest.NextCursor != "" {
		t.Fatalf("second page = %v (%q), err %v", titles(rest), rest.NextCursor, err)
	}
	// A member's done one waits for Done.
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO assignment_done (assignment_id, user_id, done_at) VALUES ($1,$2,$3)`, soon, f.viewer, now); err != nil {
		t.Fatal(err)
	}
	mine, err := f.s.ListAssignments(ctx, f.viewer, f.ws.ID, now, AssignmentListParams{Closed: true, Limit: 10})
	if err != nil || !slices.Equal(titles(mine), []string{"Later", "Shut"}) {
		t.Fatalf("a member's not done = %v, err %v", titles(mine), err)
	}
	if none, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Closed: true, Done: true, TopicIDs: []string{"tp_none"}, Limit: 10}); err != nil || len(none.Items) != 0 {
		t.Fatalf("another topic = %v, err %v", titles(none), err)
	}
	// A kind keeps only its own.
	task := f.form(t, now.Add(96*time.Hour))
	task.Kind, task.Title, task.QuizID = "unmarked", "Read", ""
	if _, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, task, now); err != nil {
		t.Fatal(err)
	}
	if quizzes, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Closed: true, Done: true, Kind: "marked", Limit: 10}); err != nil || !slices.Equal(titles(quizzes), []string{"Soon", "Later", "Shut"}) {
		t.Fatalf("graded quizzes = %v, err %v", titles(quizzes), err)
	}
	if tasks, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Closed: true, Done: true, Kind: "unmarked", Limit: 10}); err != nil || !slices.Equal(titles(tasks), []string{"Read"}) {
		t.Fatalf("assignments = %v, err %v", titles(tasks), err)
	}
	// A column sort keeps open ones first.
	byTitle, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, AssignmentListParams{Closed: true, Done: true, Sort: "title", Ascending: true, Limit: 10})
	if err != nil || !slices.Equal(titles(byTitle), []string{"Later", "Read", "Soon", "Shut"}) {
		t.Fatalf("by title = %v, err %v", titles(byTitle), err)
	}
}

// makeAssignment is CreateAssignment for any form: a marked one takes
// form.QuizID, an existing quiz, with form.Questions to freeze, as a question
// maker's graded quiz takes the quiz it writes (makeGradedQuizTx).
func (s *Store) makeAssignment(ctx context.Context, actorID, wsID string, form AssignmentForm, now time.Time) (Assignment, error) {
	if form.Kind != AssignmentMarked {
		return s.CreateAssignment(ctx, actorID, wsID, form, now)
	}
	var id string
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		var err error
		id, err = s.createAssignmentTx(ctx, tx, actorID, wsID, form, now)
		return err
	})
	if err != nil {
		return Assignment{}, err
	}
	return s.GetAssignment(ctx, actorID, id, now)
}

// form is a graded quiz's form on the fixture's quiz, or, once an assignment
// owns that one (migration 0174), on a new quiz of the class's.
func (f assignmentFixture) form(t *testing.T, due time.Time) AssignmentForm {
	t.Helper()
	return f.formBy(t, f.user, due)
}

// formBy is form for a graded quiz maker makes: on a new quiz of theirs unless
// they made the fixture's.
func (f assignmentFixture) formBy(t *testing.T, maker string, due time.Time) AssignmentForm {
	t.Helper()
	quizID := f.quiz.ID
	var owned bool
	if err := f.s.pool.QueryRow(context.Background(), `SELECT NOT EXISTS (SELECT 1 FROM materials WHERE id=$1 AND assignment_id IS NULL)`,
		quizID).Scan(&owned); err != nil {
		t.Fatal(err)
	}
	if owned || maker != f.user {
		quiz, err := f.s.CreateQuiz(context.Background(), Quiz{UserID: maker, Name: "Paper " + uid("q"), WorkspaceID: f.ws.ID,
			WorkspaceName: f.ws.Name, Questions: json.RawMessage(assignmentQuestions), Privacy: PrivacyPrivate})
		if err != nil {
			t.Fatal(err)
		}
		quizID = quiz.ID
	}
	return AssignmentForm{Kind: AssignmentMarked, Title: "Paper", QuizID: quizID, Questions: frozenFixture(t),
		DueAt: &due, Attempts: 1, AssignAll: true, Assignees: []string{}, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterSubmit, ShowGrades: GradesAutomatic, Files: []AssignmentFileRef{}}
}

// TestAssignmentRun walks a marked assignment: created with its quiz refused to
// its assignees, served from its frozen copy without keys, saved, submitted with its open part
// waiting, reported, and marked by an editor.
func TestAssignmentRun(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-run")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	limit := 30
	form := f.form(t, now.Add(24*time.Hour))
	form.TimeLimitMin = &limit
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	if created.Questions != 3 || created.Marks != 6 || created.Draft || created.Manage == nil || created.Manage.Assigned != 2 {
		t.Fatalf("created = %+v manage %+v", created, created.Manage)
	}
	// The quiz is not the assignee's to read.
	if _, err := f.s.MaterialEffectiveRole(ctx, f.viewer, f.quiz.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("the assignee reached the quiz: %v", err)
	}
	mine, err := f.s.ListAssignments(ctx, f.viewer, f.ws.ID, now, everyAssignment)
	if err != nil || len(mine.Items) != 1 || mine.Items[0].Manage != nil || mine.Items[0].Mine == nil || mine.Members != nil {
		t.Fatalf("a member's list = %+v, err %v", mine, err)
	}

	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if run.Status != "running" || run.DeadlineAt == nil || !run.DeadlineAt.Equal(now.Add(30*time.Minute)) {
		t.Fatalf("run = %+v", run)
	}
	raw, _ := json.Marshal(run.Questions)
	for _, leak := range []string{`"correct"`, "accepted", "markscheme"} {
		if strings.Contains(string(raw), leak) {
			t.Fatalf("%s reached the running attempt: %s", leak, raw)
		}
	}
	again, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now.Add(time.Minute))
	if err != nil || again.ID != run.ID {
		t.Fatalf("a second start = %v, err %v", again.ID, err)
	}
	// Saved answers come back on a reload.
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p2": "osmosis"}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	reread, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, now.Add(time.Minute))
	if err != nil || reread.Answers["p2"] != "osmosis" {
		t.Fatalf("reread = %+v, err %v", reread.Answers, err)
	}

	done, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{
		"p1": []any{float64(1)}, "p2": "osmosis", "p3": "Water moves in",
	}, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	// An answer waits, so the member reads no mark so far (Epo 2026-11-25).
	if done.Status != "submitted" || !done.GradesHidden || done.Correct != 0 || done.Late {
		t.Fatalf("submitted = %+v", done)
	}
	if owner, err := f.s.GetAssignmentAttempt(ctx, f.user, run.ID, now.Add(2*time.Minute)); err != nil ||
		owner.Correct != 3 || owner.Total != 6 || owner.WaitingMarks != 3 || owner.WaitingAnswers != 1 {
		t.Fatalf("the owner's read = %+v, err %v", owner, err)
	}
	if _, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now.Add(3*time.Minute)); !errors.Is(err, ErrAssignmentNoAttempts) {
		t.Fatalf("a start past the attempts = %v", err)
	}

	report, err := f.s.GetAssignmentReport(ctx, f.editor, created.ID, now.Add(3*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if open := rowsOn(report.Answers, "q3"); len(report.Members) != 2 || len(open) != 1 || !open[0].Waiting {
		t.Fatalf("report = %+v", report)
	}
	marked, _, err := f.s.MarkAssignmentAnswer(ctx, f.editor, run.ID, AssignmentMark{
		QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{2, 0}}}, Comment: "Say why",
	}, now.Add(4*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if marked.Correct != 5 || marked.WaitingAnswers != 0 {
		t.Fatalf("marked = %+v", marked)
	}
	own, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, now.Add(4*time.Minute))
	if err != nil || own.Questions[2]["comment"] != "Say why" || own.Questions[2]["commentByName"] == nil {
		t.Fatalf("a member's result = %+v, err %v", own.Questions, err)
	}
	var events int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM answer_events WHERE attempt_id=$1 AND source='assignment'`, run.ID).Scan(&events); err != nil {
		t.Fatal(err)
	}
	if events != 3 {
		t.Fatalf("answer events = %d", events)
	}
	// Practice never counts it.
	practice, err := f.s.WorkspacePractice(ctx, f.viewer, f.ws.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range practice.Items {
		if q.ID == f.quiz.ID {
			t.Fatal("an assigned quiz listed as its assignee's practice")
		}
	}
	if _, err := f.s.GetAttempt(ctx, run.ID, f.viewer); !errors.Is(err, ErrNotFound) {
		t.Fatalf("the plain attempt route read an assignment attempt: %v", err)
	}
	list, _, err := f.s.StudyHistory(ctx, f.viewer, HistoryParams{Limit: 10})
	if err != nil || len(list) != 0 {
		t.Fatalf("study history = %+v, err %v", list, err)
	}
}

// TestAssignmentAuthorization: members only take what went to them and read
// their own results; only a class's owner and editor members manage.
func TestAssignmentAuthorization(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-auth")
	ctx := context.Background()
	now := time.Now().UTC()
	due := now.Add(time.Hour)
	form := f.formBy(t, f.editor, due)
	form.AssignAll, form.Assignees = false, []string{f.viewer}
	created, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	notFound := func(name string, err error) {
		t.Helper()
		if !errors.Is(err, ErrNotFound) {
			t.Fatalf("%s: err = %v", name, err)
		}
	}
	_, err = f.s.makeAssignment(ctx, f.viewer, f.ws.ID, f.form(t, due), now)
	if err == nil {
		t.Fatal("a viewer created an assignment")
	}
	_, err = f.s.UpdateAssignment(ctx, f.viewer, created.ID, form, now)
	if err == nil {
		t.Fatal("a viewer changed an assignment")
	}
	if err := f.s.DeleteAssignment(ctx, f.viewer, created.ID); err == nil {
		t.Fatal("a viewer deleted an assignment")
	}
	_, err = f.s.SetAssignmentClosed(ctx, f.viewer, created.ID, true, now)
	if err == nil {
		t.Fatal("a viewer closed an assignment")
	}
	_, err = f.s.GetAssignmentReport(ctx, f.viewer, created.ID, now)
	notFound("viewer report", err)

	// Not given to them.
	_, err = f.s.GetAssignment(ctx, f.other, created.ID, now)
	notFound("other member reads", err)
	_, err = f.s.StartAssignment(ctx, f.other, created.ID, false, now)
	notFound("other member starts", err)

	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.s.GetAssignmentAttempt(ctx, f.other, run.ID, now)
	notFound("other member reads the attempt", err)
	_, err = f.s.GetAssignmentAttempt(ctx, f.editor, run.ID, now)
	notFound("staff read a running attempt", err)
	notFound("other member saves", f.s.SaveAssignmentAnswers(ctx, f.other, run.ID, map[string]any{}, now))
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{"p3": "x"}, now); err != nil {
		t.Fatal(err)
	}
	_, err = f.s.GetAssignmentAttempt(ctx, f.other, run.ID, now)
	notFound("other member reads the result", err)
	if _, err := f.s.GetAssignmentAttempt(ctx, f.user, run.ID, now); err != nil {
		t.Fatalf("the owner reads the result: %v", err)
	}
	_, _, err = f.s.MarkAssignmentAnswer(ctx, f.viewer, run.ID, AssignmentMark{QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{3, 0}}}}, now)
	if err == nil {
		t.Fatal("a member marked their own answer")
	}

	// A share-role editor edits content but is not staff here.
	sharer := newBlobTestUser(t, f.s, "assignment-auth-sharer")
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET privacy='public', share_role='editor' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.s.GetAssignmentReport(ctx, sharer, created.ID, now)
	notFound("share-role editor's report", err)
	_, err = f.s.makeAssignment(ctx, sharer, f.ws.ID, f.form(t, due), now)
	notFound("share-role editor creates", err)

	// A personal workspace hides them, deleting nothing.
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind='personal' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	if hidden, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, everyAssignment); err != nil || len(hidden.Items) != 0 {
		t.Fatalf("personal list: %+v, err %v", hidden, err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind='class' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	list, err := f.s.ListAssignments(ctx, f.user, f.ws.ID, now, everyAssignment)
	if err != nil || len(list.Items) != 1 {
		t.Fatalf("back to a class: %+v, err %v", list, err)
	}
}

// TestAssignmentAssignTo: all members covers viewers and later joiners; named
// lists and "You" reach only those.
func TestAssignmentAssignTo(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-to")
	ctx := context.Background()
	now := time.Now().UTC()
	all, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	later := newBlobTestUser(t, f.s, "assignment-to-later")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, later); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.GetAssignment(ctx, later, all.ID, now)
	if err != nil || got.Mine == nil {
		t.Fatalf("a later joiner = %+v, err %v", got, err)
	}
	staff, err := f.s.GetAssignment(ctx, f.user, all.ID, now)
	if err != nil || staff.Manage.Assigned != 3 || staff.Mine != nil {
		t.Fatalf("all members = %+v manage %+v, err %v", staff, staff.Manage, err)
	}

	form := AssignmentForm{Kind: AssignmentUnmarked, Title: "Read it", Attempts: 1, AssignAll: false, Assignees: []string{f.viewer, f.user}, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose, ShowGrades: GradesAutomatic, Files: []AssignmentFileRef{}}
	named, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	if named.Mine == nil || named.Manage.Assigned != 2 {
		t.Fatalf("named = %+v", named)
	}
	if _, err := f.s.GetAssignment(ctx, f.other, named.ID, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("someone not named read it: %v", err)
	}
	if err := f.s.SetAssignmentDone(ctx, f.viewer, named.ID, true, now); err != nil {
		t.Fatal(err)
	}
	ticked, err := f.s.GetAssignment(ctx, f.viewer, named.ID, now)
	if err != nil || !ticked.Mine.Done {
		t.Fatalf("ticked = %+v, err %v", ticked.Mine, err)
	}
	report, err := f.s.GetAssignmentReport(ctx, f.user, named.ID, now)
	if err != nil || len(report.Members) != 2 {
		t.Fatalf("report = %+v, err %v", report, err)
	}
}

// TestAssignmentLateMissingAndTimeOut: after the due date a submission is late
// until the owner closes it; the server submits what was saved at time-out and
// at closing.
func TestAssignmentLateMissingAndTimeOut(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-late")
	ctx := context.Background()
	now := time.Now().UTC()
	limit := 10
	form := f.form(t, now.Add(time.Hour))
	form.TimeLimitMin = &limit
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p2": "osmosis"}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	// Time ran out: a late save submits what was there and refuses.
	late := now.Add(11 * time.Minute)
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p2": "changed"}, late); !errors.Is(err, ErrAttemptFinished) {
		t.Fatalf("a save past the time = %v", err)
	}
	result, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, late)
	if err != nil || !result.AutoSubmitted || result.Correct != 2 {
		t.Fatalf("timed out = %+v, err %v", result, err)
	}

	// Past due the other member is missing, then submits late.
	pastDue := now.Add(2 * time.Hour)
	report, err := f.s.GetAssignmentReport(ctx, f.user, created.ID, pastDue)
	if err != nil {
		t.Fatal(err)
	}
	missing := 0
	for _, m := range report.Members {
		if m.Missing {
			missing++
		}
	}
	if missing != 1 {
		t.Fatalf("missing = %d in %+v", missing, report.Members)
	}
	second, err := f.s.StartAssignment(ctx, f.other, created.ID, false, pastDue)
	if err != nil {
		t.Fatal(err)
	}
	done, err := f.s.SubmitAssignmentAttempt(ctx, f.other, second.ID, map[string]any{}, pastDue)
	if err != nil || !done.Late {
		t.Fatalf("late submission = %+v, err %v", done, err)
	}

	// Closed: no more starts, and the sweep submits a running attempt.
	third := newBlobTestUser(t, f.s, "assignment-late-third")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, third); err != nil {
		t.Fatal(err)
	}
	running, err := f.s.StartAssignment(ctx, third, created.ID, false, pastDue)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, pastDue); err != nil {
		t.Fatal(err)
	}
	afterGrace := pastDue.Add(assignmentGrace + time.Second)
	finished, _, err := f.s.SweepAssignments(ctx, 50, afterGrace)
	if err != nil || len(finished) == 0 {
		t.Fatalf("sweep = %v, err %v", finished, err)
	}
	swept, err := f.s.GetAssignmentAttempt(ctx, third, running.ID, afterGrace)
	if err != nil || swept.Status != "submitted" || swept.AutoSubmitted {
		t.Fatalf("swept = %+v, err %v", swept, err)
	}
	fourth := newBlobTestUser(t, f.s, "assignment-late-fourth")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, fourth); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.StartAssignment(ctx, fourth, created.ID, false, pastDue); !errors.Is(err, ErrAssignmentClosed) {
		t.Fatalf("a start after closing = %v", err)
	}
}

// TestAssignmentNoLateClosesAtDue: with No late submissions it closes itself at
// the due date: a running attempt is submitted as saved, unpenalised and not
// late, nothing more is taken, and its quiz becomes practice.
func TestAssignmentNoLateClosesAtDue(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-no-late")
	ctx := context.Background()
	// In the past, as the lists read the database's clock for an open assignment.
	now := time.Now().UTC().Add(-2 * time.Hour).Truncate(time.Microsecond)
	due := now.Add(time.Hour)
	form := f.form(t, due)
	form.NoLate = true
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	if created.Closed || created.ClosedAt != nil || !created.NoLate {
		t.Fatalf("before its due date = %+v", created)
	}
	if _, released, err := f.s.SweepAssignments(ctx, 50, now); err != nil || released != 0 {
		t.Fatalf("released %d before the due date, err %v", released, err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p2": "osmosis"}, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}

	// A submit landing inside the grace still takes what the page sends.
	third := newBlobTestUser(t, f.s, "assignment-no-late-third")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, third); err != nil {
		t.Fatal(err)
	}
	almost, err := f.s.StartAssignment(ctx, third, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	inGrace, err := f.s.SubmitAssignmentAttempt(ctx, third, almost.ID, map[string]any{"p2": "osmosis"}, due.Add(5*time.Second))
	if err != nil || inGrace.AutoSubmitted || inGrace.Late || inGrace.Correct != 2 {
		t.Fatalf("a submit in the grace = %+v, err %v", inGrace, err)
	}

	past := due.Add(time.Minute)
	got, err := f.s.GetAssignment(ctx, f.user, created.ID, past)
	if err != nil || !got.Closed || got.ClosedAt == nil || !got.ClosedAt.Equal(due) {
		t.Fatalf("past its due date = closed %v at %v, err %v", got.Closed, got.ClosedAt, err)
	}
	if _, err := f.s.StartAssignment(ctx, f.other, created.ID, false, past); !errors.Is(err, ErrAssignmentClosed) {
		t.Fatalf("a start past the due date = %v", err)
	}
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p2": "changed"}, past); !errors.Is(err, ErrAttemptFinished) {
		t.Fatalf("a save past the due date = %v", err)
	}
	result, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, past)
	if err != nil || !result.AutoSubmitted || result.Late || result.LatePenaltyPct != 0 || result.Mark != 2 {
		t.Fatalf("submitted for them = %+v, err %v", result, err)
	}

	if _, released, err := f.s.SweepAssignments(ctx, 50, past); err != nil || released != 1 {
		t.Fatalf("sweep: released %d, err %v", released, err)
	}
}

// TestAssignmentNoLateSweepSubmitsRunningAttempts: the server submits for a closed
// tab, as at a timer's zero.
func TestAssignmentNoLateSweepSubmitsRunningAttempts(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-no-late-sweep")
	ctx := context.Background()
	now := time.Now().UTC()
	due := now.Add(time.Hour)
	form := f.form(t, due)
	form.NoLate = true
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p2": "osmosis"}, now); err != nil {
		t.Fatal(err)
	}
	if finished, _, err := f.s.SweepAssignments(ctx, 50, due.Add(time.Second)); err != nil || len(finished) != 0 {
		t.Fatalf("swept %v inside the grace, err %v", finished, err)
	}
	past := due.Add(time.Minute)
	if finished, _, err := f.s.SweepAssignments(ctx, 50, past); err != nil || len(finished) == 0 || finished[0].UserID != f.viewer {
		t.Fatalf("swept %v past the grace, err %v", finished, err)
	}
	var submitted bool
	if err := f.s.pool.QueryRow(ctx, `SELECT submitted_at IS NOT NULL AND auto_submitted FROM attempts WHERE id=$1`, run.ID).Scan(&submitted); err != nil {
		t.Fatal(err)
	}
	if !submitted {
		t.Fatal("the sweep left a running attempt open past a No late submissions due date")
	}
}

// TestAssignmentLatePenalty: off, late work stays open and loses its penalty off
// the submission's mark, which holds when an open part is marked later and is what
// the member, the report and the average read. Work on time loses nothing.
func TestAssignmentLatePenalty(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-penalty")
	ctx := context.Background()
	now := time.Now().UTC()
	due := now.Add(time.Hour)
	form := f.form(t, due)
	form.LatePenaltyPct = 20
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	onTime, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	inTime, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, onTime.ID, map[string]any{"p2": "osmosis"}, now)
	if err != nil || inTime.Late || inTime.LatePenaltyPct != 0 || inTime.Mark != 2 {
		t.Fatalf("on time = %+v, err %v", inTime, err)
	}

	past := due.Add(time.Hour)
	if got, err := f.s.GetAssignment(ctx, f.other, created.ID, past); err != nil || got.Closed || got.Mine == nil || !got.Mine.Missing {
		t.Fatalf("past due, open = %+v, err %v", got, err)
	}
	late, err := f.s.StartAssignment(ctx, f.other, created.ID, false, past)
	if err != nil {
		t.Fatal(err)
	}
	done, err := f.s.SubmitAssignmentAttempt(ctx, f.other, late.ID, map[string]any{
		"p1": []any{float64(1)}, "p2": "osmosis", "p3": "Water moves in",
	}, past)
	if err != nil {
		t.Fatal(err)
	}
	// Its open answer waits: the member reads no mark so far (Epo 2026-11-25),
	// staff read the late mark of what is decided.
	if !done.Late || !done.GradesHidden {
		t.Fatalf("late = %+v", done)
	}
	if staff, err := f.s.GetAssignmentAttempt(ctx, f.user, late.ID, past); err != nil ||
		staff.LatePenaltyPct != 20 || staff.Correct != 3 || staff.Mark != 2.4 {
		t.Fatalf("late, as staff read it = %+v, err %v", staff, err)
	}
	marked, _, err := f.s.MarkAssignmentAnswer(ctx, f.editor, late.ID, AssignmentMark{
		QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{2, 1}}},
	}, past)
	if err != nil {
		t.Fatal(err)
	}
	if marked.Correct != 6 || marked.Mark != 4.8 || marked.LatePenaltyPct != 20 {
		t.Fatalf("after marking the open part = %+v", marked)
	}
	mine, err := f.s.GetAssignment(ctx, f.other, created.ID, past)
	if err != nil || mine.Mine == nil || mine.Mine.Mark == nil || *mine.Mine.Mark != 4.8 || mine.Mine.LatePenaltyPct != 20 {
		t.Fatalf("a member's row = %+v, err %v", mine.Mine, err)
	}
	report, err := f.s.GetAssignmentReport(ctx, f.user, created.ID, past)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range report.Members {
		switch row.UserID {
		case f.other:
			if !row.Late || row.LatePenaltyPct != 20 || row.Mark == nil || *row.Mark != 4.8 {
				t.Fatalf("a late row = %+v", row)
			}
		case f.viewer:
			if row.Late || row.LatePenaltyPct != 0 || row.Mark == nil || *row.Mark != 2 {
				t.Fatalf("an on-time row = %+v", row)
			}
		}
	}

	// The average reads the marks after the penalty.
	for i := 0; i < 3; i++ {
		user := newBlobTestUser(t, f.s, "assignment-penalty-"+uid("m"))
		if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, user); err != nil {
			t.Fatal(err)
		}
		run, err := f.s.StartAssignment(ctx, user, created.ID, false, now)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.SubmitAssignmentAttempt(ctx, user, run.ID, map[string]any{"p2": "osmosis"}, now); err != nil {
			t.Fatal(err)
		}
	}
	got, err := f.s.GetAssignment(ctx, f.user, created.ID, past)
	if err != nil || got.Manage == nil || got.Manage.Average == nil {
		t.Fatalf("average = %+v, err %v", got.Manage, err)
	}
	// Four on time at 2 of 6 and one late at 4.8 of 6.
	want := (4*(2.0/6) + 4.8/6) / 5
	if diff := *got.Manage.Average - want; diff > 0.0001 || diff < -0.0001 {
		t.Fatalf("average = %v, want %v", *got.Manage.Average, want)
	}

	// A higher penalty, set after the work came in, reads through.
	form.LatePenaltyPct = 50
	if _, err := f.s.UpdateAssignment(ctx, f.user, created.ID, form, past); err != nil {
		t.Fatal(err)
	}
	again, err := f.s.GetAssignmentAttempt(ctx, f.other, late.ID, past)
	if err != nil || again.Mark != 3 || again.LatePenaltyPct != 50 {
		t.Fatalf("after changing the penalty = %+v, err %v", again, err)
	}
}

// TestCountedAttemptIsTheHighest (Epo 2026-11-05): a member's row and the report
// read the highest mark after any late penalty, a tie going to the latest; marks
// not fully approved compare on those decided so far, and the other submission's
// waiting answer stays on the owner's list until marking it changes which counts.
func TestCountedAttemptIsTheHighest(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-counted")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	due := now.Add(time.Hour)
	form := f.form(t, due)
	form.Attempts, form.LatePenaltyPct = 5, 20
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	take := func(at time.Time, answers map[string]any) string {
		t.Helper()
		run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, at)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, answers, at.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		return run.ID
	}
	counts := func(at time.Time, want string, mark float64, late int) (AssignmentMemberRow, AssignmentReport) {
		t.Helper()
		got, err := f.s.GetAssignment(ctx, f.viewer, created.ID, at)
		if err != nil {
			t.Fatal(err)
		}
		mine := got.Mine
		if mine == nil || mine.CountedAttemptID == nil || *mine.CountedAttemptID != want || *mine.Mark != mark || mine.LatePenaltyPct != late {
			t.Fatalf("their row = %+v, want %s at %v", mine, want, mark)
		}
		report, err := f.s.GetAssignmentReport(ctx, f.user, created.ID, at)
		if err != nil {
			t.Fatal(err)
		}
		for _, row := range report.Members {
			if row.UserID == f.viewer {
				if row.AttemptID == nil || *row.AttemptID != want || *row.Mark != mark || row.LatePenaltyPct != late {
					t.Fatalf("the report's row = %+v, want %s at %v", row, want, mark)
				}
				return row, report
			}
		}
		t.Fatal("no row in the report")
		return AssignmentMemberRow{}, report
	}
	right := map[string]any{"p1": []any{float64(1)}, "p2": "osmosis"}
	one := map[string]any{"p1": []any{float64(1)}}

	take(now, one)
	high := take(now.Add(time.Minute), right)
	counts(now.Add(2*time.Minute), high, 3, 0)
	// A lower one later leaves the higher one counting.
	take(now.Add(2*time.Minute), one)
	counts(now.Add(3*time.Minute), high, 3, 0)
	// A tie goes to the latest.
	tied := take(now.Add(3*time.Minute), right)
	counts(now.Add(4*time.Minute), tied, 3, 0)

	// Late at 3 marks decided it reads 2.4, under the 3 on time, with 3 waiting.
	past := due.Add(time.Hour)
	late := take(past, map[string]any{"p1": []any{float64(1)}, "p2": "osmosis", "p3": "Water moves in"})
	row, report := counts(past, tied, 3, 0)
	if row.WaitingAnswers != 1 {
		t.Fatalf("their row waits on %d answers, want the other submission's 1", row.WaitingAnswers)
	}
	open := rowsOn(report.Answers, "q3")
	waiting := -1
	for i, answer := range open {
		if answer.AttemptID == late {
			waiting = i
		}
	}
	if len(open) != 2 || waiting < 0 || !open[waiting].Waiting || open[waiting].AttemptNumber != 5 {
		t.Fatalf("answers to approve = %+v", report.Answers)
	}
	if got, err := f.s.GetAssignment(ctx, f.user, created.ID, past); err != nil || got.Manage.ToApprove != 1 {
		t.Fatalf("to approve = %+v, err %v", got.Manage, err)
	}
	for _, question := range report.Questions {
		if question.Submitted != 1 {
			t.Fatalf("a question counts %d answers, want one per member", question.Submitted)
		}
	}

	// Marked, the late one reads 4.8 and counts, off the list as nothing waits.
	if _, _, err := f.s.MarkAssignmentAnswer(ctx, f.editor, late, AssignmentMark{
		QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{2, 1}}},
	}, past); err != nil {
		t.Fatal(err)
	}
	row, report = counts(past, late, 4.8, 20)
	if open := rowsOn(report.Answers, "q3"); row.WaitingAnswers != 0 || len(open) != 1 || open[0].AttemptID != late || open[0].Waiting {
		t.Fatalf("after marking: %+v, answers %+v", row, report.Answers)
	}
	// A higher penalty set later reads through: 3 ties the 3 on time, to the latest.
	form.LatePenaltyPct = 50
	if _, err := f.s.UpdateAssignment(ctx, f.user, created.ID, form, past); err != nil {
		t.Fatal(err)
	}
	counts(past, late, 3, 50)
	// A mark changed down hands it back.
	if _, _, err := f.s.MarkAssignmentAnswer(ctx, f.editor, late, AssignmentMark{
		QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{1, 1}}},
	}, past); err != nil {
		t.Fatal(err)
	}
	counts(past, tied, 3, 0)
}

// TestAverageReadsTheCountedAttempts: the class average takes each member's
// highest mark, not their latest.
func TestAverageReadsTheCountedAttempts(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-counted-average")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.Attempts = 2
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	members := []string{f.viewer, f.other}
	for i := 0; i < 3; i++ {
		user := newBlobTestUser(t, f.s, "assignment-counted-"+uid("m"))
		if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, user); err != nil {
			t.Fatal(err)
		}
		members = append(members, user)
	}
	for _, user := range members {
		for i, answers := range []map[string]any{
			{"p1": []any{float64(1)}, "p2": "osmosis"},
			{"p1": []any{float64(1)}},
		} {
			at := now.Add(time.Duration(i) * time.Minute)
			run, err := f.s.StartAssignment(ctx, user, created.ID, false, at)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.s.SubmitAssignmentAttempt(ctx, user, run.ID, answers, at.Add(time.Second)); err != nil {
				t.Fatal(err)
			}
		}
	}
	got, err := f.s.GetAssignment(ctx, f.user, created.ID, now.Add(time.Hour))
	if err != nil || got.Manage == nil || got.Manage.Average == nil || got.Manage.Done != 5 {
		t.Fatalf("manage = %+v, err %v", got.Manage, err)
	}
	if diff := *got.Manage.Average - 0.5; diff > 0.0001 || diff < -0.0001 {
		t.Fatalf("average = %v, want each member's 3 of 6", *got.Manage.Average)
	}
}

// TestReviewsRateTheLatestSubmission: reviews ask what a member knows now, so the
// release rates their latest submission whichever counts, and marking an earlier
// one afterwards moves its mark alone.
func TestReviewsRateTheLatestSubmission(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-rate-latest")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.Attempts = 2
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	take := func(at time.Time, answers map[string]any) string {
		t.Helper()
		run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, at)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, answers, at.Add(time.Second)); err != nil {
			t.Fatal(err)
		}
		return run.ID
	}
	earlier := take(now, map[string]any{"p1": []any{float64(1)}, "p2": "osmosis", "p3": "Water moves in"})
	take(now.Add(time.Minute), map[string]any{"p1": []any{float64(1)}})
	rated := func() int {
		t.Helper()
		var n int
		if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM review_states WHERE user_id=$1 AND material_id=$2`, f.viewer, f.quiz.ID).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	later := now.Add(2 * time.Hour)
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, later); err != nil {
		t.Fatal(err)
	}
	if _, released, err := f.s.SweepAssignments(ctx, 50, later); err != nil || released != 1 {
		t.Fatalf("released %d, err %v", released, err)
	}
	if got := rated(); got != 1 {
		t.Fatalf("rated %d questions, want the latest submission's one", got)
	}
	if _, _, err := f.s.MarkAssignmentAnswer(ctx, f.editor, earlier, AssignmentMark{
		QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{2, 1}}},
	}, later); err != nil {
		t.Fatal(err)
	}
	if got := rated(); got != 1 {
		t.Fatalf("marking an earlier submission rated it: %d", got)
	}
}

// TestAssignmentFrozenCopyAndDelete: a draft freezes at publishing, and deleting
// takes its attempts and gives the quiz back.
func TestAssignmentFrozenCopyAndDelete(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-frozen")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.Draft, form.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	// A draft counts its quiz as it stands (Epo 2026-12-03).
	if !draft.Draft || draft.Questions != 3 || draft.Marks != 6 {
		t.Fatalf("draft = %+v", draft)
	}
	if _, err := f.s.GetAssignment(ctx, f.viewer, draft.ID, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a member read a draft: %v", err)
	}
	published, err := f.s.PublishAssignment(ctx, f.user, draft.ID, f.snapshot(frozenFixture(t)), now.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if published.Draft || published.Questions != 3 || !published.PostedAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("published = %+v", published)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, draft.ID, false, now.Add(time.Minute))
	if err != nil || len(run.Questions) != 3 {
		t.Fatalf("run = %+v, err %v", run, err)
	}
	if err := f.s.DeleteAssignment(ctx, f.user, draft.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.s.DeleteAssignment(ctx, f.user, draft.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete err=%v, want not found", err)
	}
	var left int
	if err := f.s.pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM attempts WHERE id=$1) + (SELECT count(*) FROM materials WHERE id=$2)`,
		run.ID, f.quiz.ID).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 0 {
		t.Fatal("deleting left its attempts or its own quiz")
	}
}

// gradedForm is a graded quiz's settings as the New graded quiz dialog sends
// them with its questions (Epo 2026-11-16): no quiz named.
func gradedForm(due time.Time) *AssignmentForm {
	return &AssignmentForm{Kind: AssignmentMarked, Title: "Paper", DueAt: &due, Attempts: 1, AssignAll: true,
		Assignees: []string{}, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterSubmit, ShowGrades: GradesAutomatic,
		Files: []AssignmentFileRef{}}
}

// TestGradedQuizMadeWithItsQuiz (Epo 2026-11-16): a graded quiz is made with
// its questions in one write: the new quiz is the assignment's own, hidden,
// and a published one froze the questions as stored; a draft freezes none.
// createAssignment makes no graded quiz from an existing quiz, and a form
// refused up front writes nothing.
func TestGradedQuizMadeWithItsQuiz(t *testing.T) {
	f := newAssignmentFixture(t, "graded-quiz-made")
	ctx := context.Background()
	now := time.Now().UTC()
	content, err := materialdoc.QuizDocument(json.RawMessage(assignmentQuestions), nil)
	if err != nil {
		t.Fatal(err)
	}
	mt, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.editor, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: MaterialQuiz, Title: "Made with it", Content: content, Hidden: true, GradedQuiz: gradedForm(now.Add(time.Hour))})
	if err != nil {
		t.Fatal(err)
	}
	if mt.AssignmentID == "" || !mt.Hidden {
		t.Fatalf("the quiz = owner %q hidden %v", mt.AssignmentID, mt.Hidden)
	}
	made, err := f.s.GetAssignment(ctx, f.editor, mt.AssignmentID, now)
	if err != nil || made.Kind != AssignmentMarked || made.Draft || made.Questions != 3 || made.Marks != 6 {
		t.Fatalf("its graded quiz = %+v, err %v", made, err)
	}
	// MCP's trash_item names the graded quiz to its staff alone (Epo
	// 2026-12-03), and names the assignments listing an item it trashed.
	for user, want := range map[string]string{f.editor: mt.AssignmentID, f.viewer: ""} {
		if got, err := f.s.MCPGradedQuizOf(ctx, user, mt.ID); err != nil || got != want {
			t.Fatalf("MCPGradedQuizOf(%s) = %q, %v; want %q", user, got, err, want)
		}
	}
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO assignment_files (assignment_id, material_id, position) VALUES ($1,$2,0)`,
		mt.AssignmentID, mt.ID); err != nil {
		t.Fatal(err)
	}
	holding, err := f.s.MCPAssignmentsHolding(ctx, f.editor, MCPItem{Kind: MCPItemMaterial, ID: mt.ID})
	if err != nil || len(holding) != 1 || holding[0] != (MCPAssignmentRef{ID: mt.AssignmentID, Title: made.Title}) {
		t.Fatalf("MCPAssignmentsHolding = %+v, %v", holding, err)
	}
	if holding, err := f.s.MCPAssignmentsHolding(ctx, f.viewer, MCPItem{Kind: MCPItemMaterial, ID: mt.ID}); err != nil || len(holding) != 0 {
		t.Fatalf("to a member, MCPAssignmentsHolding = %+v, %v", holding, err)
	}
	draft := gradedForm(now.Add(time.Hour))
	draft.Draft = true
	drafted, err := f.s.CreateMaterialDraft(ctx, MaterialDraft{ActorUserID: f.editor, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: MaterialQuiz, Title: "Generated", Questions: json.RawMessage(assignmentQuestions), Hidden: true, GradedQuiz: draft})
	if err != nil {
		t.Fatal(err)
	}
	held, err := f.s.GetAssignment(ctx, f.editor, drafted.AssignmentID, now)
	if err != nil || !held.Draft || held.Questions != 3 || held.Marks != 6 {
		t.Fatalf("a draft graded quiz = %+v, err %v", held, err)
	}
	// Its report lists its quiz's questions before any are frozen.
	report, err := f.s.GetAssignmentReport(ctx, f.editor, drafted.AssignmentID, now)
	if err != nil || len(report.Questions) != 3 {
		t.Fatalf("a draft's report = %+v, err %v", report.Questions, err)
	}

	var refused *AssignmentInputError
	named := f.form(t, now.Add(time.Hour))
	if _, err := f.s.CreateAssignment(ctx, f.user, f.ws.ID, named, now); !errors.As(err, &refused) {
		t.Fatalf("createAssignment took a quiz: %v", err)
	}
	if err := f.s.CheckGradedQuiz(ctx, f.user, f.ws.ID, named, now); !errors.As(err, &refused) {
		t.Fatalf("a form naming a quiz passed: %v", err)
	}
	if err := f.s.CheckGradedQuiz(ctx, f.user, f.ws.ID, *gradedForm(now.Add(time.Hour)), now); err != nil {
		t.Fatal(err)
	}
	undated := gradedForm(now)
	undated.DueAt = nil
	if _, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: MaterialQuiz, Title: "Refused", Content: content, GradedQuiz: undated}); !errors.As(err, &refused) {
		t.Fatalf("an undated graded quiz: %v", err)
	}
	var left int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM materials WHERE workspace_id=$1 AND title='Refused'`, f.ws.ID).Scan(&left); err != nil || left != 0 {
		t.Fatalf("a refused graded quiz left %d quizzes, err %v", left, err)
	}
}

// TestCopyQuestionsHoldsAWholeQuizToItsBounds: a whole quiz's copy holds what
// the quiz holds, a merge's parts past the quiz cap and a question's past
// its cap included (QuizBounds, Epo 2026-11-22), while picked bank questions
// are an add at the caps. Fails if copying a valid stored quiz into a graded
// quiz is refused again, or a bank pick may pass a cap.
func TestCopyQuestionsHoldsAWholeQuizToItsBounds(t *testing.T) {
	var qs []map[string]any
	for n := 0; n <= fieldlimits.QuizParts; n += fieldlimits.QuizQuestionParts {
		var parts []any
		for i := n; i < n+fieldlimits.QuizQuestionParts && i <= fieldlimits.QuizParts; i++ {
			parts = append(parts, map[string]any{"id": fmt.Sprintf("p%d", i), "marks": 1, "solution": []any{},
				"blocks": []any{map[string]any{"type": "text", "text": "Answer?"}},
				"answer": map[string]any{"type": "short", "accepted": []any{"alpha"}}})
		}
		qs = append(qs, map[string]any{"id": fmt.Sprintf("q%d", n), "layout": "paper", "labels": "letters", "stem": []any{}, "parts": parts})
	}
	owners := make([]string, len(qs))
	if _, err := copyQuestions(qs, owners, map[string]string{}, true, true); err != nil {
		t.Fatalf("a whole quiz of %d parts: %v", fieldlimits.QuizParts+1, err)
	}
	if _, err := copyQuestions(qs, owners, map[string]string{}, false, false); !errors.Is(err, materialdoc.ErrInvalid) {
		t.Fatalf("an add of %d parts: %v", fieldlimits.QuizParts+1, err)
	}
	// One question a merge took past its parts cap.
	long := qs[:2]
	long[0]["parts"] = append(long[0]["parts"].([]any), long[1]["parts"].([]any)[0])
	long = long[:1]
	if _, err := copyQuestions(long, owners[:1], map[string]string{}, true, true); err != nil {
		t.Fatalf("a whole quiz's question of %d parts: %v", fieldlimits.QuizQuestionParts+1, err)
	}
	if _, err := copyQuestions(long, owners[:1], map[string]string{}, false, false); !errors.Is(err, materialdoc.ErrInvalid) {
		t.Fatalf("a bank pick of %d parts: %v", fieldlimits.QuizQuestionParts+1, err)
	}
}

// TestCopyQuizToGradedQuiz (Epo 2026-11-16): a graded quiz is made from a copy
// of a practice quiz or of another graded quiz's own, with fresh ids and the
// images copied as the new quiz's own rows.
func TestCopyQuizToGradedQuiz(t *testing.T) {
	f := newAssignmentFixture(t, "graded-quiz-copy")
	ctx := context.Background()
	now := time.Now().UTC()
	assetID := uid("asset")
	qs := frozenFixture(t)
	qs[0]["stem"] = []any{map[string]any{"type": "image", "image": map[string]any{"assetId": assetID}, "width": 10, "height": 10, "description": "Figure"}}
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$4,$4,'figure.png','image',$5,'image/png',10,'ready',now())`,
		assetID, f.ws.ID, f.quiz.ID, f.user, "editor-assets/graded-copy/"+uid("blob")); err != nil {
		t.Fatal(err)
	}
	copyOf := func(source string, questions []map[string]any, title string) (Assignment, Material) {
		t.Helper()
		form := gradedForm(now.Add(time.Hour))
		form.Title = title
		made, _, err := f.s.CopyQuizToGradedQuiz(ctx, QuizCopy{ActorID: f.editor, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
			SourceID: source, Questions: questions, Title: title, Form: *form}, now)
		if err != nil {
			t.Fatal(err)
		}
		var quizID string
		if err := f.s.pool.QueryRow(ctx, `SELECT id FROM materials WHERE assignment_id=$1`, made.ID).Scan(&quizID); err != nil {
			t.Fatal(err)
		}
		quiz, err := f.s.GetMaterial(ctx, quizID)
		if err != nil {
			t.Fatal(err)
		}
		return made, quiz
	}
	imageOf := func(quizID string) EditorAsset {
		t.Helper()
		quiz, err := f.s.GetQuiz(ctx, quizID)
		if err != nil {
			t.Fatal(err)
		}
		var got []map[string]any
		if err := json.Unmarshal(quiz.Questions, &got); err != nil {
			t.Fatal(err)
		}
		if len(got) != 3 || got[0]["id"] == "q1" {
			t.Fatalf("copied questions = %v", got)
		}
		id := got[0]["stem"].([]any)[0].(map[string]any)["image"].(map[string]any)["assetId"].(string)
		asset, err := f.s.GetEditorAsset(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return asset
	}

	// From the practice quiz.
	first, firstQuiz := copyOf(f.quiz.ID, qs, "Term 1")
	if first.Questions != 3 || firstQuiz.Title != "Term 1" || !firstQuiz.Hidden {
		t.Fatalf("copied = %+v, quiz %+v", first, firstQuiz)
	}
	// A made-up name is numbered against what Files lists (Epo 2026-11-20):
	// the graded quiz's own quiz is not there, a second listed "Term 1" is.
	if name, err := f.s.DisambiguateMaterialTitle(ctx, f.ws.ID, "Term 1"); err != nil || name != "Term 1" {
		t.Fatalf("beside a graded quiz's own quiz = %q, err %v", name, err)
	}
	listed, err := materialdoc.QuizDocument(json.RawMessage(assignmentQuestions), nil)
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
			Kind: MaterialQuiz, Title: "Term 1", Content: listed}); err != nil {
			t.Fatalf("a repeated name: %v", err)
		}
	}
	if name, err := f.s.DisambiguateMaterialTitle(ctx, f.ws.ID, "Term 1"); err != nil || name != "Term 1 2" {
		t.Fatalf("beside a listed quiz = %q, err %v", name, err)
	}
	image := imageOf(firstQuiz.ID)
	if image.ID == assetID || image.MaterialID != firstQuiz.ID || image.UserID != f.editor {
		t.Fatalf("the copy's image = %+v", image)
	}
}

// TestGradedQuizOwnsItsQuiz (Epo 2026-11-14, migration 0174): creating a graded
// quiz makes the quiz its own: it lists nowhere, for staff either, only staff
// open it, and it can't be shown, trashed or cloned on its own. Closing keeps it held.
func TestGradedQuizOwnsItsQuiz(t *testing.T) {
	f := newAssignmentFixture(t, "graded-quiz-owner")
	ctx := context.Background()
	now := time.Now().UTC()
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.GetMaterial(ctx, f.quiz.ID)
	if err != nil || quiz.AssignmentID != created.ID || !quiz.Hidden {
		t.Fatalf("the quiz = owner %q hidden %v, err %v", quiz.AssignmentID, quiz.Hidden, err)
	}
	for _, user := range []string{f.user, f.editor, f.viewer} {
		refs, err := f.s.ListMaterialRefs(ctx, user, f.ws.ID)
		if err != nil {
			t.Fatal(err)
		}
		for _, ref := range refs {
			if ref.ID == f.quiz.ID {
				t.Fatalf("%s lists the graded quiz's quiz", user)
			}
		}
		practice, err := f.s.WorkspacePractice(ctx, user, f.ws.ID, user != f.viewer, now)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range practice.Items {
			if item.ID == f.quiz.ID {
				t.Fatalf("%s has the graded quiz's quiz in Practice", user)
			}
		}
	}
	if !f.keepsQuiz(t, f.editor) || f.keepsQuiz(t, f.viewer) || f.keepsQuiz(t, f.other) {
		t.Fatal("only staff open the graded quiz's quiz")
	}
	if err := f.s.SetItemHidden(ctx, f.user, agenttools.KindMaterial, f.quiz.ID, false); !errors.Is(err, ErrNotFound) {
		t.Fatalf("showing the quiz to members: %v", err)
	}
	if _, err := f.s.TrashMaterial(ctx, f.user, f.quiz.ID, "", AgentOperation{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("trashing the quiz alone: %v", err)
	}
	if _, _, err := f.s.CloneMaterial(ctx, f.user, f.quiz.ID, CloneTarget{Name: "Copy"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cloning the quiz alone: %v", err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, now); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.s.SweepAssignments(ctx, 50, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if f.keepsQuiz(t, f.viewer) {
		t.Fatal("released, the graded quiz's quiz reached a member")
	}
}

// TestAssignmentFrozenImages: the copy's images are its own rows, charged to who
// published, so deleting the quiz leaves them; a workspace clone leaves them out;
// deleting the assignment deletes them.
func TestAssignmentFrozenImages(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-images")
	ctx := context.Background()
	now := time.Now().UTC()
	assetID := uid("asset")
	questions := json.RawMessage(`[{"id":"q1","stem":[{"type":"image","image":{"assetId":"` + assetID + `"},"width":10,"height":10,"description":"Figure"}],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]}]`)
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "With figure", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name, Questions: questions, Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	objectPath := "editor-assets/assignment-images/" + uid("blob")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$4,$4,'figure.png','image',$5,'image/png',10,'ready',now())`, assetID, f.ws.ID, quiz.ID, f.user, objectPath); err != nil {
		t.Fatal(err)
	}
	var qs []map[string]any
	if err := json.Unmarshal(questions, &qs); err != nil {
		t.Fatal(err)
	}
	form := f.form(t, now.Add(time.Hour))
	form.QuizID, form.Questions = quiz.ID, qs
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	var copied string
	if err := f.s.pool.QueryRow(ctx, `SELECT id FROM editor_assets WHERE assignment_id=$1`, created.ID).Scan(&copied); err != nil {
		t.Fatalf("no frozen image row: %v", err)
	}
	if copied == assetID {
		t.Fatal("the copy names the quiz's own image")
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if raw, _ := json.Marshal(run.Questions); !strings.Contains(string(raw), copied) || strings.Contains(string(raw), assetID) {
		t.Fatalf("the running copy's images = %s", raw)
	}
	if len(run.RemovedAssetIDs) != 0 {
		t.Fatalf("removed = %v", run.RemovedAssetIDs)
	}

	clone, err := f.s.CloneWorkspace(ctx, f.user, f.ws.ID, WorkspaceCreate{Name: "Clone", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	var cloned int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM editor_assets WHERE workspace_id=$1`, clone.ID).Scan(&cloned); err != nil {
		t.Fatal(err)
	}
	// The graded quiz's quiz stays behind, and its image with it.
	if cloned != 0 {
		t.Fatalf("a clone holds %d images, want none", cloned)
	}

	if err := f.s.DeleteAssignment(ctx, f.user, created.ID); err != nil {
		t.Fatal(err)
	}
	var left int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM editor_assets WHERE id=$1`, copied).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if left != 0 {
		t.Fatal("deleting the assignment left its frozen image")
	}
}

// assignedRow reads the quiz's row as userID lists it, and whether it lists.
func (f assignmentFixture) assignedRow(t *testing.T, userID string) (MaterialRef, bool) {
	t.Helper()
	refs, err := f.s.ListMaterialRefs(context.Background(), userID, f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, ref := range refs {
		if ref.ID == f.quiz.ID {
			return ref, true
		}
	}
	return MaterialRef{}, false
}

func (f assignmentFixture) inPractice(t *testing.T, userID string, now time.Time) bool {
	t.Helper()
	practice, err := f.s.WorkspacePractice(context.Background(), userID, f.ws.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range practice.Items {
		if q.ID == f.quiz.ID {
			return true
		}
	}
	return false
}

// TestClassViewersCloneNothing: a viewer member of a class copies neither it nor
// anything in it, while the same member of a personal workspace does, and staff
// always.
func TestClassViewersCloneNothing(t *testing.T) {
	f := newAssignmentFixture(t, "class-clone")
	ctx := context.Background()
	file, err := f.s.createReadyFile(ctx, f.ws.ID, f.user, "notes.md", "md", nil, "", 10, "sources/"+uid("cc"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.CloneWorkspace(ctx, f.viewer, f.ws.ID, WorkspaceCreate{Name: "Copy"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("workspace clone = %v, want ErrForbidden", err)
	}
	if _, _, err := f.s.CloneMaterial(ctx, f.viewer, f.quiz.ID, CloneTarget{Name: "Copy"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("quiz clone = %v, want ErrForbidden", err)
	}
	if _, _, err := f.s.CloneFile(ctx, f.viewer, file.ID, CloneTarget{Name: "Copy"}); !errors.Is(err, ErrForbidden) {
		t.Fatalf("file clone = %v, want ErrForbidden", err)
	}
	if rights := fileCloneRight(t, f.s, f.viewer, file.ID); rights {
		t.Fatal("a class viewer's file row offers Clone")
	}
	if rights := fileCloneRight(t, f.s, f.editor, file.ID); !rights {
		t.Fatal("a teaching assistant's file row does not offer Clone")
	}
	copied, err := f.s.CloneWorkspace(ctx, f.editor, f.ws.ID, WorkspaceCreate{Name: "Staff copy"})
	if err != nil || copied.Kind != WorkspaceClass {
		t.Fatalf("a teaching assistant's clone = %+v, err %v", copied, err)
	}

	if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind='personal' WHERE id=$1`, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.s.CloneMaterial(ctx, f.viewer, f.quiz.ID, CloneTarget{Name: "Copy"}); err != nil {
		t.Fatalf("a personal workspace's viewer clones: %v", err)
	}
	if rights := fileCloneRight(t, f.s, f.viewer, file.ID); !rights {
		t.Fatal("a personal viewer's file row does not offer Clone")
	}
}

func fileCloneRight(t *testing.T, s *Store, userID, fileID string) bool {
	t.Helper()
	page, err := s.ListOwnedFiles(context.Background(), userID, FileListFilter{All: true, Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range page.Items {
		if file.ID == fileID && file.Rights != nil {
			return file.Rights.Clone
		}
	}
	t.Fatalf("%s does not list %s", userID, fileID)
	return false
}

// TestAssignmentSweepPassesOverABadRow: an attempt that cannot submit and an
// assignment that cannot release leave the others' to go through.
// A batch that a failing row fills still reaches the row behind it in a later sweep.
func TestAssignmentSweepReachesARowBehindABadOne(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-sweep-starved")
	ctx := context.Background()
	now := time.Now().UTC()
	open := func() (Assignment, AssignmentAttempt) {
		t.Helper()
		created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
		if err != nil {
			t.Fatal(err)
		}
		run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, now); err != nil {
			t.Fatal(err)
		}
		return created, run
	}
	bad, _ := open()
	_, goodRun := open()
	t.Cleanup(func() { _, _ = f.s.pool.Exec(ctx, `DELETE FROM assignments WHERE id=$1`, bad.ID) })
	if _, err := f.s.pool.Exec(ctx, `UPDATE assignments SET questions='{"bad":true}' WHERE id=$1`, bad.ID); err != nil {
		t.Fatal(err)
	}
	for range 200 {
		if _, _, err := f.s.SweepAssignments(ctx, 1, now.Add(time.Minute)); err != nil {
			t.Fatal(err)
		}
		var submitted bool
		if err := f.s.pool.QueryRow(ctx, `SELECT submitted_at IS NOT NULL FROM attempts WHERE id=$1`, goodRun.ID).Scan(&submitted); err != nil {
			t.Fatal(err)
		}
		if submitted {
			return
		}
	}
	t.Fatal("the good attempt never left the queue behind the bad one")
}

// A publisher locked out of their account hides nothing from the class's staff:
// the owner still republishes and deletes what that publisher is charged for.
func TestAssignmentLockedPublisherLeavesStaffWritesOpen(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-locked-publisher")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	publish := func() Assignment {
		t.Helper()
		created, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, f.formBy(t, f.editor, now.Add(time.Hour)), now)
		if err != nil {
			t.Fatal(err)
		}
		return created
	}
	republished, deleted := publish(), publish()
	if _, err := f.s.pool.Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, f.editor); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RepublishAssignment(ctx, f.user, republished.ID, f.snapshot(frozenFixture(t)[:1]), now); err != nil {
		t.Fatalf("republish err=%v", err)
	}
	var payer string
	if err := f.s.pool.QueryRow(ctx, `SELECT frozen_by FROM assignments WHERE id=$1`, republished.ID).Scan(&payer); err != nil || payer != f.user {
		t.Fatalf("payer=%q err=%v, want the owner who republished", payer, err)
	}
	if err := f.s.DeleteAssignment(ctx, f.user, deleted.ID); err != nil {
		t.Fatalf("delete err=%v", err)
	}
	if err := f.s.DeleteAssignment(ctx, f.user, deleted.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second delete err=%v, want not found", err)
	}
}

// Deleting is one of the things a frozen account keeps, for an assignment too:
// frozen staff still delete one, and Republish, which writes, stays refused.
func TestFrozenStaffDeleteAnAssignment(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-frozen-staff")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, f.formBy(t, f.editor, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	pushFrozen(t, f.s, f.editor, f.ws.ID)
	_, err = f.s.RepublishAssignment(ctx, f.editor, created.ID, f.snapshot(frozenFixture(t)[:1]), now)
	wantOverQuotaLock(t, "frozen republish", err)
	if err := f.s.DeleteAssignment(ctx, f.editor, created.ID); err != nil {
		t.Fatalf("frozen delete err=%v", err)
	}
}

func TestAssignmentSweepPassesOverABadRow(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-sweep-bad")
	ctx := context.Background()
	now := time.Now().UTC()
	open := func() (Assignment, AssignmentAttempt) {
		t.Helper()
		created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
		if err != nil {
			t.Fatal(err)
		}
		run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
		if err != nil {
			t.Fatal(err)
		}
		return created, run
	}
	bad, badRun := open()
	good, goodRun := open()
	t.Cleanup(func() { _, _ = f.s.pool.Exec(ctx, `DELETE FROM assignments WHERE id=$1`, bad.ID) })
	submitted, err := f.s.StartAssignment(ctx, f.other, bad.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.other, submitted.ID, map[string]any{}, now); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{bad.ID, good.ID} {
		if _, err := f.s.SetAssignmentClosed(ctx, f.user, id, true, now); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE assignments SET questions='{"bad":true}' WHERE id=$1`, bad.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE attempts SET questions='{"bad":true}' WHERE id=$1`, submitted.ID); err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.s.SweepAssignments(ctx, 200, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	finished := func(attemptID string) bool {
		t.Helper()
		var done bool
		if err := f.s.pool.QueryRow(ctx, `SELECT submitted_at IS NOT NULL FROM attempts WHERE id=$1`, attemptID).Scan(&done); err != nil {
			t.Fatal(err)
		}
		return done
	}
	released := func(id string) bool {
		t.Helper()
		var done bool
		if err := f.s.pool.QueryRow(ctx, `SELECT released_at IS NOT NULL FROM assignments WHERE id=$1`, id).Scan(&done); err != nil {
			t.Fatal(err)
		}
		return done
	}
	if finished(badRun.ID) || released(bad.ID) {
		t.Fatal("the bad row went through")
	}
	if !finished(goodRun.ID) || !released(good.ID) {
		t.Fatalf("the good row stayed: submitted %v, released %v", finished(goodRun.ID), released(good.ID))
	}
}

// TestDepartedAssigneeLeavesTheForm: a name who left the workspace is off the
// assignment's list, so the form saves what it was given.
func TestDepartedAssigneeLeavesTheForm(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-departed")
	ctx := context.Background()
	now := time.Now().UTC()
	form := f.form(t, now.Add(time.Hour))
	form.AssignAll, form.Assignees = false, []string{f.viewer, f.other}
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `DELETE FROM workspace_members WHERE workspace_id=$1 AND user_id=$2`, f.ws.ID, f.other); err != nil {
		t.Fatal(err)
	}
	read, err := f.s.GetAssignment(ctx, f.user, created.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(read.Manage.Assignees, []string{f.viewer}) {
		t.Fatalf("assignees = %v, want the viewer alone", read.Manage.Assignees)
	}
	form.Assignees = read.Manage.Assignees
	if _, err := f.s.UpdateAssignment(ctx, f.user, created.ID, form, now); err != nil {
		t.Fatalf("saving the form: %v", err)
	}
}

// TestPersonalWorkspaceStartsNoAssignment: after a switch to personal a start
// answers not found before any clock begins, and a tick too. Back in a class both
// work.
func TestPersonalWorkspaceStartsNoAssignment(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-personal-start")
	ctx := context.Background()
	now := time.Now().UTC()
	marked, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	unmarked, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, AssignmentForm{Kind: AssignmentUnmarked, Title: "Read it", Attempts: 1,
		AssignAll: true, Assignees: []string{}, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose, ShowGrades: GradesAutomatic, Files: []AssignmentFileRef{}}, now)
	if err != nil {
		t.Fatal(err)
	}
	setKind := func(kind WorkspaceKind) {
		t.Helper()
		if _, err := f.s.pool.Exec(ctx, `UPDATE workspaces SET kind=$2 WHERE id=$1`, f.ws.ID, kind); err != nil {
			t.Fatal(err)
		}
	}
	setKind(WorkspacePersonal)
	if _, err := f.s.StartAssignment(ctx, f.viewer, marked.ID, false, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a start in a personal workspace = %v", err)
	}
	var attempts int
	if err := f.s.pool.QueryRow(ctx, `SELECT count(*) FROM attempts WHERE assignment_id=$1`, marked.ID).Scan(&attempts); err != nil {
		t.Fatal(err)
	}
	if attempts != 0 {
		t.Fatal("the refused start began an attempt")
	}
	if err := f.s.SetAssignmentDone(ctx, f.viewer, unmarked.ID, true, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a tick in a personal workspace = %v", err)
	}
	setKind(WorkspaceClass)
	if _, err := f.s.StartAssignment(ctx, f.viewer, marked.ID, false, now); err != nil {
		t.Fatalf("a start back in a class: %v", err)
	}
	if err := f.s.SetAssignmentDone(ctx, f.viewer, unmarked.ID, true, now); err != nil {
		t.Fatalf("a tick back in a class: %v", err)
	}
}

// keepsQuiz: whether the user's device may keep a copy of the quiz, the refusal
// the room's own rule (rooms.rs) holds too.
func (f assignmentFixture) keepsQuiz(t *testing.T, user string) bool {
	t.Helper()
	ids, err := f.s.ReadableMaterialIDs(context.Background(), user, []string{f.quiz.ID})
	if err != nil {
		t.Fatal(err)
	}
	return slices.Contains(ids, f.quiz.ID)
}

// TestClosingGivesTheOpenPageTheGrace (Epo 2026-11-05): after staff close it, the
// page taking it has the grace to send what it holds; past that the server submits
// what was saved. Neither reads as the time running out.
func TestClosingGivesTheOpenPageTheGrace(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-close-grace")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	third := newBlobTestUser(t, f.s, "assignment-close-grace-third")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, f.ws.ID, third); err != nil {
		t.Fatal(err)
	}
	saved := map[string]any{"p1": []any{float64(1)}}
	onPage := map[string]any{"p1": []any{float64(1)}, "p2": "osmosis"}
	start := func(user string) string {
		t.Helper()
		run, err := f.s.StartAssignment(ctx, user, created.ID, false, now)
		if err != nil {
			t.Fatal(err)
		}
		if err := f.s.SaveAssignmentAnswers(ctx, user, run.ID, saved, now); err != nil {
			t.Fatal(err)
		}
		return run.ID
	}
	inGrace, pastGrace, left := start(f.viewer), start(f.other), start(third)
	running, err := f.s.RunningAttemptUsers(ctx, created.ID)
	if err != nil || len(running) != 3 {
		t.Fatalf("running = %v, err %v", running, err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, now); err != nil {
		t.Fatal(err)
	}

	during := now.Add(assignmentGrace - time.Second)
	got, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, inGrace, onPage, during)
	if err != nil || got.Status != "submitted" || got.Correct != 3 || got.AutoSubmitted {
		t.Fatalf("a submit in the grace = %+v, err %v", got, err)
	}
	if _, _, err := f.s.SweepAssignments(ctx, 50, during); err != nil {
		t.Fatal(err)
	}
	if got, err := f.s.GetAssignmentAttempt(ctx, third, left, during); err != nil || got.Status != "running" {
		t.Fatalf("the sweep in the grace = %+v, err %v", got, err)
	}

	after := now.Add(assignmentGrace + time.Second)
	got, err = f.s.SubmitAssignmentAttempt(ctx, f.other, pastGrace, onPage, after)
	if err != nil || got.Correct != 1 || got.AutoSubmitted {
		t.Fatalf("a submit past the grace = %+v, err %v", got, err)
	}
	if _, _, err := f.s.SweepAssignments(ctx, 50, after); err != nil {
		t.Fatal(err)
	}
	got, err = f.s.GetAssignmentAttempt(ctx, third, left, after)
	if err != nil || got.Status != "submitted" || got.Correct != 1 || got.AutoSubmitted {
		t.Fatalf("swept = %+v, err %v", got, err)
	}
	if running, err := f.s.RunningAttemptUsers(ctx, created.ID); err != nil || len(running) != 0 {
		t.Fatalf("running after = %v, err %v", running, err)
	}
}

// TestPastedImagesFollowTheReadRule (security regression): pasting an image's id
// into one's own note copies it only for who may read it, as resolving it does:
// neither a hidden quiz's image for a viewer, nor a frozen copy's for a member it
// did not go to. Fails if adopting goes back to workspace access.
func TestPastedImagesFollowTheReadRule(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-paste")
	ctx := context.Background()
	now := time.Now().UTC()
	asset := func(materialID string) string {
		t.Helper()
		id := uid("asset")
		if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
			VALUES ($1,$2,$3,$4,$4,'figure.png','image',$5,'image/png',10,'ready',now())`,
			id, f.ws.ID, materialID, f.user, "editor-assets/assignment-paste/"+uid("blob")); err != nil {
			t.Fatal(err)
		}
		return id
	}
	hiddenQuiz, err := f.s.CreateMaterialDraft(ctx, MaterialDraft{
		ActorUserID: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name, Kind: MaterialQuiz, Title: "Hidden", Hidden: true,
		Questions: json.RawMessage(assignmentQuestions),
	})
	if err != nil {
		t.Fatal(err)
	}
	// A graded quiz's own quiz is held always, so the visible one is another.
	shownQuiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Shown", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(assignmentQuestions), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	hiddenAsset, shownAsset := asset(hiddenQuiz.ID), asset(shownQuiz.ID)

	questions := frozenFixture(t)
	questions[0]["stem"] = []any{map[string]any{"type": "image", "image": map[string]any{"assetId": shownAsset}, "width": 10, "height": 10, "description": "Figure"}}
	form := f.form(t, now.Add(time.Hour))
	form.AssignAll, form.Assignees, form.Questions = false, []string{f.viewer}, questions
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	var frozen string
	if err := f.s.pool.QueryRow(ctx, `SELECT id FROM editor_assets WHERE assignment_id=$1`, created.ID).Scan(&frozen); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, now); err != nil {
		t.Fatal(err)
	}

	// The other viewer's own workspace and note, where the id gets pasted.
	own, err := f.s.CreateWorkspace(ctx, f.other, WorkspaceCreate{Name: "Mine", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.other, WorkspaceID: own.ID, WorkspaceName: own.Name,
		Kind: "note", Title: "Mine", Content: noteWithImages(t)})
	if err != nil {
		t.Fatal(err)
	}
	adopted, _, err := f.s.AdoptEditorAssets(ctx, f.other, own.ID, note.ID, []string{hiddenAsset, shownAsset, frozen},
		planlimits.Limits{ImageBytes: 2 << 20, SourceFileBytes: 10 << 20})
	if err != nil {
		t.Fatal(err)
	}
	if adopted[hiddenAsset] != "" || adopted[frozen] != "" {
		t.Fatalf("the viewer pasted what it cannot read: %v", adopted)
	}
	if adopted[shownAsset] == "" {
		t.Fatalf("the viewer cannot paste the visible quiz's image: %v", adopted)
	}
}

// TestChangedMarkCountsOnce: a changed mark replaces the earlier one, so a zero
// corrected to full marks leaves no wrong answer behind in the topic's label.
func TestChangedMarkCountsOnce(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-changed-mark")
	ctx := context.Background()
	now := time.Now().UTC()
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{"p1": []any{float64(1)}, "p2": "wrong", "p3": "because"}, now); err != nil {
		t.Fatal(err)
	}
	mark := func(at time.Time, items ...float64) {
		t.Helper()
		if _, _, err := f.s.MarkAssignmentAnswer(ctx, f.user, run.ID, AssignmentMark{
			QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: items}},
		}, at); err != nil {
			t.Fatal(err)
		}
	}
	mark(now.Add(time.Minute), 0, 0)
	mark(now.Add(2*time.Minute), 2, 1)
	topics, err := f.s.topicStandings(ctx, f.viewer, f.ws.ID, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if len(topics) != 1 || topics[0].Right != 2 || topics[0].Wrong != 1 || topics[0].Label != review.LabelFamiliar {
		t.Fatalf("the topic = %+v, want two right of three, familiar", topics)
	}
}

// TestAssignmentChargesItsFrozenQuestions: the frozen question JSON is charged to
// whoever published, not who drafted (Epo 2026-11-05), is refused past the limit
// with no images in it, and leaves the meter with the assignment or its workspace;
// a purge ends the charge and the class keeps the paper. The recount agrees at
// every step.
func TestAssignmentChargesItsFrozenQuestions(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-charge")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	used := func(user string) int64 {
		t.Helper()
		usage, err := f.s.unlockedStorageUsage(ctx, f.s.pool, user)
		if err != nil {
			t.Fatal(err)
		}
		var recount, reserved int64
		if err := f.s.pool.QueryRow(ctx, storageRecountSQL, user).Scan(&recount, &reserved); err != nil {
			t.Fatal(err)
		}
		if usage.UsedBytes != recount {
			t.Fatalf("the meter reads %d, the recount %d", usage.UsedBytes, recount)
		}
		return usage.UsedBytes
	}
	owner, editor := used(f.user), used(f.editor)

	form := f.form(t, now.Add(time.Hour))
	form.Draft, form.Questions = true, nil
	draft, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	if used(f.user) != owner || used(f.editor) != editor {
		t.Fatal("a draft was charged")
	}
	if _, err := f.s.PublishAssignment(ctx, f.editor, draft.ID, f.snapshot(frozenFixture(t)), now); err != nil {
		t.Fatal(err)
	}
	var size int64
	if err := f.s.pool.QueryRow(ctx, `SELECT octet_length(questions::text) FROM assignments WHERE id=$1`, draft.ID).Scan(&size); err != nil {
		t.Fatal(err)
	}
	if got := used(f.editor); size == 0 || got != editor+size {
		t.Fatalf("the publisher's meter = %d, want %d + %d", got, editor, size)
	}
	if used(f.user) != owner {
		t.Fatal("whoever drafted it was charged")
	}
	if err := f.s.DeleteAssignment(ctx, f.user, draft.ID); err != nil {
		t.Fatal(err)
	}
	if used(f.editor) != editor {
		t.Fatal("deleting it left its charge")
	}

	// The editor makes the graded quiz's quiz before their storage fills.
	full := f.formBy(t, f.editor, now.Add(time.Hour))
	withQuiz := used(f.editor)
	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=$2 WHERE user_id=$1`,
		f.editor, mustPlanLimits(t, f.s, PlanFree).StorageBytes-size+1); err != nil {
		t.Fatal(err)
	}
	var quota *QuotaExceededError
	if _, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, full, now); !errors.As(err, &quota) {
		t.Fatalf("publishing past the limit = %v", err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=$2 WHERE user_id=$1`, f.editor, withQuiz); err != nil {
		t.Fatal(err)
	}

	if _, err := f.s.makeAssignment(ctx, f.editor, f.ws.ID, full, now); err != nil {
		t.Fatal(err)
	}
	if err := f.s.DeleteWorkspace(ctx, f.user, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	if used(f.editor) != editor {
		t.Fatal("deleting the workspace left the charge")
	}

	// A purge of the publisher: the paper stays, charged to nobody.
	g := newAssignmentFixture(t, "assignment-charge-purge")
	kept, err := g.s.makeAssignment(ctx, g.editor, g.ws.ID, g.formBy(t, g.editor, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := g.s.RequestAccountDeletion(ctx, g.editor, true); err != nil {
		t.Fatal(err)
	}
	if err := g.s.PurgeUser(ctx, g.editor); err != nil {
		t.Fatal(err)
	}
	var payer *string
	var frozen []byte
	if err := g.s.pool.QueryRow(ctx, `SELECT frozen_by, questions FROM assignments WHERE id=$1`, kept.ID).Scan(&payer, &frozen); err != nil {
		t.Fatal(err)
	}
	if payer != nil || len(frozen) == 0 {
		t.Fatalf("after the purge: payer %v, %d bytes of questions", payer, len(frozen))
	}
}

// TestLockedOwnerStartsNoAssignment (security regression): the owner's account
// locked, a class is out of reach, so a start and a tick answer 404 and write
// nothing, as every other read does (assignmentStaff). Fails without the check in
// StartAssignment or SetAssignmentDone.
func TestLockedOwnerStartsNoAssignment(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-locked-owner")
	ctx := context.Background()
	now := time.Now().UTC()
	marked, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	unmarked, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, AssignmentForm{Kind: AssignmentUnmarked, Title: "Read it", Attempts: 1,
		AssignAll: true, Assignees: []string{}, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose, ShowGrades: GradesAutomatic, Files: []AssignmentFileRef{}}, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE users SET suspended_at=now(), suspended_reason='test' WHERE id=$1`, f.user); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.StartAssignment(ctx, f.viewer, marked.ID, false, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a start under a locked owner = %v", err)
	}
	if err := f.s.SetAssignmentDone(ctx, f.viewer, unmarked.ID, true, now); !errors.Is(err, ErrNotFound) {
		t.Fatalf("a tick under a locked owner = %v", err)
	}
	var written int
	if err := f.s.pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM attempts WHERE assignment_id=$1)
		+ (SELECT count(*) FROM assignment_done WHERE assignment_id=$2)`, marked.ID, unmarked.ID).Scan(&written); err != nil {
		t.Fatal(err)
	}
	if written != 0 {
		t.Fatalf("the refused requests wrote %d rows", written)
	}
}

// TestFrozenImagesPasteForNobody (security regression): a frozen copy's image
// reads for who it went to and staff, and pastes for neither; the quiz's own image
// pastes for staff and not for an assignee it is refused to. Fails without the
// frozen check in AdoptEditorAssets.
func TestFrozenImagesPasteForNobody(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-frozen-paste")
	ctx := context.Background()
	now := time.Now().UTC()
	source := uid("asset")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$4,$4,'figure.png','image',$5,'image/png',10,'ready',now())`,
		source, f.ws.ID, f.quiz.ID, f.user, "editor-assets/frozen-paste/"+uid("blob")); err != nil {
		t.Fatal(err)
	}
	questions := frozenFixture(t)
	questions[0]["stem"] = []any{map[string]any{"type": "image", "image": map[string]any{"assetId": source}, "width": 10, "height": 10, "description": "Figure"}}
	form := f.form(t, now.Add(time.Hour))
	form.Questions = questions
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	frozen, err := scanEditorAsset(f.s.pool.QueryRow(ctx, `SELECT `+editorAssetCols+` FROM editor_assets WHERE assignment_id=$1`, created.ID))
	if err != nil {
		t.Fatal(err)
	}
	limits := planlimits.Limits{ImageBytes: 2 << 20, SourceFileBytes: 10 << 20}

	// The assignee reads it and pastes neither it nor the quiz's own image.
	if readable, err := f.s.EditorAssetReadable(ctx, f.viewer, frozen); err != nil || !readable {
		t.Fatalf("the assignee reads the frozen image: %v, %v", readable, err)
	}
	own, err := f.s.CreateWorkspace(ctx, f.viewer, WorkspaceCreate{Name: "Mine", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.viewer, WorkspaceID: own.ID, WorkspaceName: own.Name,
		Kind: "note", Title: "Mine", Content: noteWithImages(t)})
	if err != nil {
		t.Fatal(err)
	}
	adopted, _, err := f.s.AdoptEditorAssets(ctx, f.viewer, own.ID, note.ID, []string{frozen.ID, source}, limits)
	if err != nil {
		t.Fatal(err)
	}
	if len(adopted) != 0 {
		t.Fatalf("the assignee pasted %v", adopted)
	}

	// Staff read it and paste only the quiz's.
	staffNote, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Staff", Content: noteWithImages(t)})
	if err != nil {
		t.Fatal(err)
	}
	adopted, _, err = f.s.AdoptEditorAssets(ctx, f.user, f.ws.ID, staffNote.ID, []string{frozen.ID, source}, limits)
	if err != nil {
		t.Fatal(err)
	}
	if adopted[frozen.ID] != "" || adopted[source] == "" {
		t.Fatalf("staff pasted %v", adopted)
	}
}

// TestAttachedFilesOpen: what a posted assignment attaches opens for its
// members and staff (Epo 2026-12-24, "Yes, anything attached"), hidden from
// members, and moved to a workspace they are not in, included; a draft opens
// nothing, and none of it for anyone else.
func TestAttachedFilesOpen(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-attached")
	ctx := context.Background()
	now := time.Now().UTC()
	file := uploadWorkspaceFile(t, f.s, f.user, f.ws.ID)
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Read me", Content: materialTestContent(t, "intro")})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET hidden=true WHERE id=$1`, note.ID); err != nil {
		t.Fatal(err)
	}
	form := AssignmentForm{Kind: AssignmentUnmarked, Title: "Read it", Attempts: 1, Draft: true,
		Assignees: []string{f.viewer}, Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose, ShowGrades: GradesAutomatic,
		Files: []AssignmentFileRef{{FileID: file.ID}, {MaterialID: note.ID}}}
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	target, err := f.s.CreateWorkspace(ctx, f.user, WorkspaceCreate{Name: "Elsewhere", Tags: []TagRef{}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.MoveFiles(ctx, f.user, []string{file.ID}, MoveTarget{WorkspaceID: target.ID}); err != nil {
		t.Fatal(err)
	}
	opens := func(user string, want bool) {
		t.Helper()
		fileRole, fileErr := f.s.FileReadRole(ctx, user, file.ID)
		noteRole, noteErr := f.s.MaterialEffectiveRole(ctx, user, note.ID)
		if !want {
			if !errors.Is(fileErr, ErrNotFound) || !errors.Is(noteErr, ErrNotFound) {
				t.Fatalf("%s opens the file as %q, %v, and the note as %q, %v", user, fileRole, fileErr, noteRole, noteErr)
			}
			return
		}
		if fileErr != nil || noteErr != nil || fileRole != RoleViewer {
			t.Fatalf("%s: the file = %q, %v, the note = %q, %v", user, fileRole, fileErr, noteRole, noteErr)
		}
	}
	opens(f.viewer, false)
	if _, err := f.s.PublishAssignment(ctx, f.user, created.ID, AssignmentQuiz{}, now); err != nil {
		t.Fatal(err)
	}
	opens(f.viewer, true)
	opens(f.editor, true)
	opens(f.other, false)
	read, err := f.s.GetAssignment(ctx, f.viewer, created.ID, now)
	if err != nil || len(read.Files) != 2 {
		t.Fatalf("the member's list = %+v, %v", read.Files, err)
	}
	if moved := read.Files[0]; moved.WorkspaceID != nil || moved.WorkspaceName != "" {
		t.Fatalf("the moved file says where it went: %+v", moved)
	}
	// The file's own workspace, chat and Files stay closed to them.
	if _, err := f.s.FileEffectiveRole(ctx, f.viewer, file.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("the moved file's own access = %v", err)
	}
}

// TestRepublishReplacesTheFrozenCopy: a running attempt gets the new copy and
// loses answers to what left it; a submission keeps its marks, and what left the
// copy stays on the report while it holds an answer; a closed one is refused.
func TestRepublishReplacesTheFrozenCopy(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-republish")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	done, err := f.s.StartAssignment(ctx, f.other, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.other, done.ID, map[string]any{"p2": "osmosis", "p3": "A long answer"}, now); err != nil {
		t.Fatal(err)
	}
	running, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := f.s.RepublishAssignment(ctx, f.viewer, created.ID, f.snapshot(frozenFixture(t)[:1]), now); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a member republished: %v", err)
	}
	later := now.Add(time.Minute)
	got, err := f.s.RepublishAssignment(ctx, f.editor, created.ID, f.snapshot(frozenFixture(t)[:1]), later)
	if err != nil {
		t.Fatal(err)
	}
	if got.Questions != 1 || got.Marks != 1 || !got.PostedAt.Equal(later) {
		t.Fatalf("republished = %+v", got)
	}

	view, err := f.s.GetAssignmentAttempt(ctx, f.viewer, running.ID, later)
	if err != nil || len(view.Questions) != 1 {
		t.Fatalf("the running attempt = %+v, err %v", view, err)
	}
	finished, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, running.ID, map[string]any{"p1": []any{float64(1)}, "p3": "gone"}, later)
	if err != nil {
		t.Fatal(err)
	}
	if finished.Total != 1 || finished.Correct != 1 {
		t.Fatalf("submitted on the new copy = %+v", finished)
	}

	// Read by staff: its open answer still waits, so its member sees no mark.
	kept, err := f.s.GetAssignmentAttempt(ctx, f.user, done.ID, later)
	if err != nil {
		t.Fatal(err)
	}
	if len(kept.Questions) != 3 || kept.Total != 6 || kept.Correct != 2 {
		t.Fatalf("the earlier submission = %+v", kept)
	}
	report, err := f.s.GetAssignmentReport(ctx, f.user, created.ID, later)
	if err != nil {
		t.Fatal(err)
	}
	waiting := false
	for _, row := range report.Answers {
		waiting = waiting || (row.QuestionID == "q3" && row.Waiting)
	}
	if len(report.Questions) != 3 || !waiting {
		t.Fatalf("report questions = %d, q3 waiting = %v", len(report.Questions), waiting)
	}
	// What left the copy can still be marked.
	marked, _, err := f.s.MarkAssignmentAnswer(ctx, f.editor, done.ID, AssignmentMark{
		QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{2, 0}}},
	}, later)
	if err != nil {
		t.Fatal(err)
	}
	if marked.Correct != 4 || marked.WaitingAnswers != 0 {
		t.Fatalf("marked = %+v", marked)
	}

	if _, err := f.s.RepublishAssignment(ctx, f.user, created.ID, AssignmentQuiz{}, later); !errors.Is(err, ErrAssignmentQuizGone) {
		t.Fatalf("no quiz = %v", err)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, later); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RepublishAssignment(ctx, f.user, created.ID, f.snapshot(frozenFixture(t)), later); !errors.Is(err, ErrAssignmentClosed) {
		t.Fatalf("closed = %v", err)
	}
}

// TestRepublishPaysOnlyForWhatItAdds: an image the assignment holds keeps its row,
// and the questions' charge moves to who republished at the new size.
func TestRepublishPaysOnlyForWhatItAdds(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-republish-pay")
	ctx := context.Background()
	now := time.Now().UTC()
	assetID := uid("asset")
	questions := `[{"id":"q1","stem":[{"type":"image","image":{"assetId":"` + assetID + `"},"width":10,"height":10,"description":"Figure"}],"layout":"paper","labels":"letters","parts":[{"id":"p1","blocks":[{"type":"text","text":"Pick"}],"answer":{"type":"mcq","options":["a","b"],"correct":[1]},"marks":1,"solution":[]}]}]`
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$4,$4,'figure.png','image',$5,'image/png',10,'ready',now())`,
		assetID, f.ws.ID, f.quiz.ID, f.user, "editor-assets/assignment-republish/"+uid("blob")); err != nil {
		t.Fatal(err)
	}
	decoded := func() []map[string]any {
		t.Helper()
		var qs []map[string]any
		if err := json.Unmarshal([]byte(questions), &qs); err != nil {
			t.Fatal(err)
		}
		return qs
	}
	used := func(user string) int64 {
		t.Helper()
		usage, err := f.s.unlockedStorageUsage(ctx, f.s.pool, user)
		if err != nil {
			t.Fatal(err)
		}
		var recount, reserved int64
		if err := f.s.pool.QueryRow(ctx, storageRecountSQL, user).Scan(&recount, &reserved); err != nil {
			t.Fatal(err)
		}
		if usage.UsedBytes != recount {
			t.Fatalf("the meter reads %d, the recount %d", usage.UsedBytes, recount)
		}
		return usage.UsedBytes
	}
	form := f.form(t, now.Add(time.Hour))
	form.Questions = decoded()
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	var held string
	if err := f.s.pool.QueryRow(ctx, `SELECT id FROM editor_assets WHERE assignment_id=$1`, created.ID).Scan(&held); err != nil {
		t.Fatal(err)
	}
	owner := used(f.user)
	if _, err := f.s.RepublishAssignment(ctx, f.user, created.ID, f.snapshot(decoded()), now); err != nil {
		t.Fatal(err)
	}
	var rows int
	var frozen string
	if err := f.s.pool.QueryRow(ctx, `SELECT (SELECT count(*) FROM editor_assets WHERE assignment_id=$1), questions::text FROM assignments WHERE id=$1`, created.ID).Scan(&rows, &frozen); err != nil {
		t.Fatal(err)
	}
	if rows != 1 || !strings.Contains(frozen, held) || used(f.user) != owner {
		t.Fatalf("after the same quiz: %d image rows, meter %d, want 1 and %d", rows, used(f.user), owner)
	}
	var size int64
	if err := f.s.pool.QueryRow(ctx, `SELECT frozen_bytes FROM assignments WHERE id=$1`, created.ID).Scan(&size); err != nil {
		t.Fatal(err)
	}
	editor := used(f.editor)
	if _, err := f.s.RepublishAssignment(ctx, f.editor, created.ID, f.snapshot(decoded()), now); err != nil {
		t.Fatal(err)
	}
	if used(f.editor) != editor+size || used(f.user) != owner-size {
		t.Fatalf("after an editor's: editor %d, owner %d, want %d and %d", used(f.editor), used(f.user), editor+size, owner-size)
	}

	// Past the limit it is refused; what it replaces doesn't count against it.
	room := mustPlanLimits(t, f.s, PlanFree).StorageBytes - used(f.editor)
	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=used_bytes+$2 WHERE user_id=$1`, f.editor, room); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RepublishAssignment(ctx, f.editor, created.ID, f.snapshot(decoded()), now); err != nil {
		t.Fatalf("no bigger, at the limit: %v", err)
	}
	longer := decoded()
	longer[0]["title"] = strings.Repeat("x", 500)
	var quota *QuotaExceededError
	if _, err := f.s.RepublishAssignment(ctx, f.editor, created.ID, f.snapshot(longer), now); !errors.As(err, &quota) {
		t.Fatalf("bigger, at the limit = %v", err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=used_bytes-$2 WHERE user_id=$1`, f.editor, room); err != nil {
		t.Fatal(err)
	}

	// A new image beside the one it holds goes to who republished, and deleting
	// frees each from its own payer.
	secondID := uid("asset")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO editor_assets
		(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path, content_type, size_bytes, status, completed_at)
		VALUES ($1,$2,$3,$4,$4,'second.png','image',$5,'image/png',20,'ready',now())`,
		secondID, f.ws.ID, f.quiz.ID, f.user, "editor-assets/assignment-republish/"+uid("blob")); err != nil {
		t.Fatal(err)
	}
	both := decoded()
	both[0]["stem"] = append(both[0]["stem"].([]any), map[string]any{"type": "image", "image": map[string]any{"assetId": secondID}, "width": 10.0, "height": 10.0, "description": "Second"})
	if _, err := f.s.RepublishAssignment(ctx, f.editor, created.ID, f.snapshot(both), now); err != nil {
		t.Fatal(err)
	}
	var grown int64
	if err := f.s.pool.QueryRow(ctx, `SELECT frozen_bytes FROM assignments WHERE id=$1`, created.ID).Scan(&grown); err != nil {
		t.Fatal(err)
	}
	if used(f.editor) != editor+grown+20 {
		t.Fatalf("with a second image: editor %d, want %d", used(f.editor), editor+grown+20)
	}
	if err := f.s.DeleteAssignment(ctx, f.user, created.ID); err != nil {
		t.Fatal(err)
	}
	if used(f.editor) != editor {
		t.Fatalf("deleted: editor %d, want %d", used(f.editor), editor)
	}
	// Less the questions and its image, and the graded quiz's own quiz goes with
	// it, its images too (migration 0174); the meter still matches its recount.
	if got := used(f.user); got > owner-size-10 {
		t.Fatalf("deleted: owner %d, want at most %d", got, owner-size-10)
	}
}

// TestCountedAttemptComparesShares: after a republish changes the total, the
// highest share counts, not the most marks.
func TestCountedAttemptComparesShares(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-shares")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.Attempts = 2
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	first, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	// 2 of 6.
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, first.ID, map[string]any{"p2": "osmosis"}, now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.RepublishAssignment(ctx, f.user, created.ID, f.snapshot(frozenFixture(t)[:1]), now); err != nil {
		t.Fatal(err)
	}
	second, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	// 1 of 1, fewer marks and a higher share.
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, second.ID, map[string]any{"p1": []any{float64(1)}}, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.GetAssignment(ctx, f.viewer, created.ID, now.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if got.Mine == nil || got.Mine.CountedAttemptID == nil || *got.Mine.CountedAttemptID != second.ID {
		t.Fatalf("their row = %+v, want %s", got.Mine, second.ID)
	}
}

// TestRepublishDropsAnswersThatNoLongerFit: a saved answer goes when what it chose
// changed, and stays when only the key or the wording did.
func TestRepublishDropsAnswersThatNoLongerFit(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-republish-answers")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.SaveAssignmentAnswers(ctx, f.viewer, run.ID, map[string]any{"p1": []any{float64(1)}, "p2": "osmosis"}, now); err != nil {
		t.Fatal(err)
	}
	// Its key and wording only: both answers stay.
	keyed := frozenFixture(t)
	first := keyed[0]["parts"].([]any)[0].(map[string]any)
	first["answer"].(map[string]any)["correct"] = []any{float64(0)}
	first["blocks"] = []any{map[string]any{"type": "text", "text": "Pick one"}}
	if _, err := f.s.RepublishAssignment(ctx, f.user, created.ID, f.snapshot(keyed), now); err != nil {
		t.Fatal(err)
	}
	view, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Answers) != 2 {
		t.Fatalf("after a key change: %v", view.Answers)
	}
	// The chosen option moved: its answer goes, the other stays.
	moved := frozenFixture(t)
	moved[0]["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)["options"] = []any{"b", "a"}
	if _, err := f.s.RepublishAssignment(ctx, f.user, created.ID, f.snapshot(moved), now); err != nil {
		t.Fatal(err)
	}
	if view, err = f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, now); err != nil {
		t.Fatal(err)
	}
	if _, gone := view.Answers["p1"]; gone || view.Answers["p2"] != "osmosis" {
		t.Fatalf("after moving an option: %v", view.Answers)
	}
}

func TestStillAnswers(t *testing.T) {
	mcq := func(options ...any) map[string]any { return map[string]any{"type": "mcq", "options": options} }
	ordering := func(items ...any) map[string]any { return map[string]any{"type": "ordering", "items": items} }
	matching := func(options ...any) map[string]any { return map[string]any{"type": "matching", "options": options} }
	gaps := func(n int) map[string]any { return map[string]any{"type": "gaps", "accepted": make([]any, n)} }
	for _, c := range []struct {
		name          string
		before, after map[string]any
		value         any
		want          bool
	}{
		{"an option added after it", mcq("a", "b"), mcq("a", "b", "c"), []any{float64(1)}, true},
		{"its option moved", mcq("a", "b"), mcq("b", "a"), []any{float64(1)}, false},
		{"its option gone", mcq("a", "b"), mcq("a"), []any{float64(1)}, false},
		{"an ordering's items reordered", ordering("a", "b"), ordering("b", "a"), []any{"a", "b"}, true},
		{"an ordering's item retyped", ordering("a", "b"), ordering("a", "c"), []any{"a", "b"}, false},
		{"a matching option kept", matching("x", "y"), matching("x"), map[string]any{"l": "x"}, true},
		{"a matching option gone", matching("x", "y"), matching("x"), map[string]any{"l": "y"}, false},
		{"as many gaps", gaps(2), gaps(2), []any{"a", "b"}, true},
		{"another number of gaps", gaps(2), gaps(3), []any{"a", "b"}, false},
		{"another type", mcq("a"), ordering("a"), []any{float64(0)}, false},
		{"a short answer", map[string]any{"type": "short"}, map[string]any{"type": "short", "unit": "m"}, "1", true},
		{"a function made a program", map[string]any{"type": "coding", "language": "java"}, map[string]any{"type": "coding", "language": "java", "program": true}, map[string]any{"source": "x"}, false},
		{"a program still a program", map[string]any{"type": "coding", "language": "java", "program": true}, map[string]any{"type": "coding", "language": "java", "program": true}, map[string]any{"source": "x"}, true},
	} {
		if got := stillAnswers(c.before, c.after, c.value); got != c.want {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
}

// TestReportKeepsWhatLeftTheCopy: a part a republish took from a question stays on
// the report with its waiting answer, and a member whose copy has no open part has
// nothing waiting when the question gains one.
func TestReportKeepsWhatLeftTheCopy(t *testing.T) {
	take := func(id string, answers map[string]any, qs []map[string]any) reportAttempt {
		graded, given := gradeAttempt(qs, answers)
		byID := map[string]map[string]any{}
		for _, q := range graded {
			byID[q["id"].(string)] = q
		}
		return reportAttempt{id: id, userID: "u" + id, answers: given, graded: byID}
	}
	waiting := take("a", map[string]any{"p3": "Long answer"}, frozenFixture(t))

	// q3 keeps its id and gets a closed part in place of its open one.
	now := frozenFixture(t)
	now[2]["parts"] = []any{map[string]any{"id": "p4", "blocks": []any{map[string]any{"type": "text", "text": "Pick"}},
		"answer": map[string]any{"type": "mcq", "options": []any{"a", "b"}, "correct": []any{float64(1)}}, "marks": float64(1), "solution": []any{}}}
	reports, rows := questionReports(withRemoved(now, []reportAttempt{waiting}), []reportAttempt{waiting}, nil)
	if parts := reports[2].Question["parts"].([]any); len(parts) != 2 {
		t.Fatalf("q3 has %d parts, want its new one and the one it lost", len(parts))
	}
	found := false
	for _, row := range rows {
		found = found || (row.QuestionID == "q3" && row.Waiting)
	}
	if !found {
		t.Fatalf("the waiting answer has no row: %+v", rows)
	}

	// q1 gains an open part: a member who took the old copy has nothing to mark.
	gained := frozenFixture(t)
	gained[0]["parts"] = append(gained[0]["parts"].([]any), frozenFixture(t)[2]["parts"].([]any)[0])
	_, rows = questionReports(withRemoved(gained, []reportAttempt{waiting}), []reportAttempt{waiting}, nil)
	for _, row := range rows {
		if row.QuestionID == "q1" && row.Waiting {
			t.Fatalf("a row waiting with nothing to mark: %+v", row)
		}
	}
}

// Its quiz saved after the last publish reads as changed (Epo 2026-11-14).
func TestAssignmentSaysItsQuizChanged(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-quiz-changed")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, f.form(t, now.Add(time.Hour)), now)
	if err != nil {
		t.Fatal(err)
	}
	if created.Manage.QuizChanged {
		t.Fatal("a quiz untouched since publishing reads as changed")
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET updated_at=$2 WHERE id=$1`, f.quiz.ID, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	got, err := f.s.GetAssignment(ctx, f.user, created.ID, now)
	if err != nil {
		t.Fatal(err)
	}
	if !got.Manage.QuizChanged {
		t.Fatal("a quiz saved after publishing doesn't read as changed")
	}
	// Its Settings' Last edited: the quiz's last save.
	if got.Manage.QuizUpdatedAt == nil || !got.Manage.QuizUpdatedAt.Equal(now.Add(time.Minute)) {
		t.Fatalf("quizUpdatedAt = %v, want %v", got.Manage.QuizUpdatedAt, now.Add(time.Minute))
	}
	republished, err := f.s.RepublishAssignment(ctx, f.user, created.ID, f.snapshot(frozenFixture(t)), now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if republished.Manage.QuizChanged {
		t.Fatal("a republished quiz reads as changed")
	}
	// A graded quiz made with its quiz in one transaction: the quiz takes the
	// database's clock, later than the handler's now.
	copied, _, err := f.s.CopyQuizToGradedQuiz(ctx, QuizCopy{ActorID: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		SourceID: f.quiz.ID, Questions: frozenFixture(t), Title: "Copy", Form: *gradedForm(now.Add(time.Hour))}, now.Add(-time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if copied.Manage.QuizChanged {
		t.Fatal("a graded quiz made with its quiz reads as changed")
	}
}

// An assignment attaches no canvas, as in the app, and says so: MCP's
// list_files lists canvases beside the class's files.
func TestAssignmentAttachesNoCanvas(t *testing.T) {
	f := newAssignmentFixture(t, "assignment-canvas")
	ctx := context.Background()
	now := time.Now().UTC()
	canvas, err := f.s.CreateCanvas(ctx, f.user, "Board", f.ws.ID)
	if err != nil {
		t.Fatal(err)
	}
	form := AssignmentForm{Kind: AssignmentUnmarked, Title: "Read it", Attempts: 1, AssignAll: true, Assignees: []string{},
		Marking: MarkingAIApprove, ShowAnswers: AnswersAfterClose, ShowGrades: GradesAutomatic,
		Files: []AssignmentFileRef{{MaterialID: canvas.ID}}}
	var refused *AssignmentInputError
	if _, err := f.s.CreateAssignment(ctx, f.user, f.ws.ID, form, now); !errors.As(err, &refused) ||
		refused.Detail != "a canvas can't be attached to an assignment" {
		t.Fatalf("attaching a canvas = %v", err)
	}
}

// Answers shown after it closes (Epo 2026-11-08, mock C3): a member's results
// carry their marks but no keys while classmates can still answer, and the keys
// once it closes.
func TestAnswersShownAfterClose(t *testing.T) {
	f := newAssignmentFixture(t, "answers-after-close")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.ShowAnswers = AnswersAfterClose
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{"p3": "The membrane is dilute."}, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	// Marked, so nothing waits: a waiting answer hides the results whole.
	if _, _, err := f.s.MarkAssignmentAnswer(ctx, f.user, run.ID, AssignmentMark{QuestionID: "q3", Parts: []AssignmentPartMark{{PartID: "p3", Items: []float64{1, 0}}}}, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	open, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, now.Add(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	if open.ShowAnswers || openPart(t, open.Questions)["markscheme"] != nil {
		t.Fatalf("keys while open: %+v", openPart(t, open.Questions))
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	closed, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, now.Add(2*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !closed.ShowAnswers || openPart(t, closed.Questions)["markscheme"] == nil {
		t.Fatalf("no keys after closing: %+v", openPart(t, closed.Questions))
	}
}

// Grades shown by hand (Epo 2026-11-08, mocks C4, S7, T5): until staff release
// them a member's results hold their answers alone, their row no mark, their
// topic labels none of these answers, and closing makes no practice; release
// shows them all, and the sweep then makes it practice.
func TestManualGradesWaitForRelease(t *testing.T) {
	f := newAssignmentFixture(t, "grades-manual")
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	form := f.form(t, now.Add(time.Hour))
	form.ShowGrades = GradesManual
	created, err := f.s.makeAssignment(ctx, f.user, f.ws.ID, form, now)
	if err != nil {
		t.Fatal(err)
	}
	run, err := f.s.StartAssignment(ctx, f.viewer, created.ID, false, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.SubmitAssignmentAttempt(ctx, f.viewer, run.ID, map[string]any{"p2": "osmosis"}, now.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	at := now.Add(time.Minute)
	asked := func() int {
		t.Helper()
		topics, err := f.s.WorkspaceStudyTopics(ctx, f.viewer, f.ws.ID, false, at)
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, topic := range topics.Topics {
			n += topic.Asked
		}
		return n
	}

	hidden, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, at)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(hidden)
	if err != nil {
		t.Fatal(err)
	}
	if !hidden.GradesHidden || hidden.Correct != 0 || hidden.Total != 0 || strings.Contains(string(raw), `"awarded"`) || strings.Contains(string(raw), "markscheme") {
		t.Fatalf("grades before release: %s", raw)
	}
	list, err := f.s.ListAssignments(ctx, f.viewer, f.ws.ID, at, everyAssignment)
	if err != nil {
		t.Fatal(err)
	}
	if row := list.Items[0]; !row.GradesHidden || row.Mine == nil || !row.Mine.Done || row.Mine.Mark != nil {
		t.Fatalf("row before release = %+v / %+v", row, row.Mine)
	}
	if n := asked(); n != 0 {
		t.Fatalf("topic labels counted %d answers before release", n)
	}
	if _, err := f.s.SetAssignmentClosed(ctx, f.user, created.ID, true, at); err != nil {
		t.Fatal(err)
	}
	if _, released, err := f.s.SweepAssignments(ctx, 50, at.Add(time.Minute)); err != nil || released != 0 {
		t.Fatalf("closing before release made practice: %d, %v", released, err)
	}

	if _, _, err := f.s.ReleaseAssignmentGrades(ctx, f.viewer, created.ID, at); !errors.Is(err, ErrForbidden) {
		t.Fatalf("a member's release = %v", err)
	}
	released, told, err := f.s.ReleaseAssignmentGrades(ctx, f.user, created.ID, at)
	if err != nil || released.Manage.GradesReleasedAt == nil || released.GradesHidden {
		t.Fatalf("release = %+v, %v", released.Manage, err)
	}
	// The bell tells the member who handed it in (T, Epo 2026-11-08).
	if len(told) != 1 || told[0].UserID != f.viewer || !strings.Contains(string(told[0].Data), "grades_released") {
		t.Fatalf("told = %+v", told)
	}
	shown, err := f.s.GetAssignmentAttempt(ctx, f.viewer, run.ID, at)
	if err != nil {
		t.Fatal(err)
	}
	if shown.GradesHidden || shown.Correct != 2 || !shown.ShowAnswers {
		t.Fatalf("after release = %+v", shown)
	}
	if n := asked(); n == 0 {
		t.Fatal("topic labels left the answers out after release")
	}
	if _, practice, err := f.s.SweepAssignments(ctx, 50, at.Add(time.Minute)); err != nil || practice != 1 {
		t.Fatalf("sweep after release made practice %d, %v", practice, err)
	}
}

// TestReviewShowsTheMembersOrder: a shuffled mcq reads in the order its member
// was shown (the attempt's seeded view), with the answers or without.
func TestReviewShowsTheMembersOrder(t *testing.T) {
	graded := []map[string]any{{"id": "q1", "parts": []any{map[string]any{
		"id": "p1", "marks": 1.0, "blocks": []any{},
		"answer": map[string]any{"type": "mcq", "options": []any{"A", "B", "C", "D", "E"}, "correct": []any{1.0}, "shuffle": true},
	}}}}
	order := func(qs []map[string]any) any {
		return qs[0]["parts"].([]any)[0].(map[string]any)["answer"].(map[string]any)["order"]
	}
	views, err := questions.LearnerViewsSeeded(graded, "at_1")
	if err != nil {
		t.Fatal(err)
	}
	want := order(views)
	without, err := gradedWithoutKeys(graded, false, "at_1")
	if err != nil {
		t.Fatal(err)
	}
	if got := order(without); !reflect.DeepEqual(got, want) {
		t.Fatalf("without answers: order %v, want %v", got, want)
	}
	if err := withShownOrders(graded, "at_1"); err != nil {
		t.Fatal(err)
	}
	if got := order(graded); !reflect.DeepEqual(got, want) {
		t.Fatalf("with answers: order %v, want %v", got, want)
	}
}

// rowsOn is the report's answer rows on one question.
func rowsOn(rows []AssignmentAnswerRow, questionID string) []AssignmentAnswerRow {
	var out []AssignmentAnswerRow
	for _, row := range rows {
		if row.QuestionID == questionID {
			out = append(out, row)
		}
	}
	return out
}
