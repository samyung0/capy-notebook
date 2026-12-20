package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/review"
)

// Study progress and review state are per user and private: anyone who can
// read the workspace records their own, frozen accounts included. Nothing here
// is copied by clone or charged to storage.

type StudySummary struct {
	RecentAttempts []Attempt `json:"recentAttempts" nullable:"false"`
	// Reviewable counts the rated questions and cards a review session draws on.
	Reviewable int `json:"reviewable"`
	// QuickReview is the Study tab's short practice (quickReview): up to
	// quickReviewItems flashcards and single-part quick questions.
	QuickReview []ReviewItem `json:"quickReview" nullable:"false"`
	// Unfinished is the latest whole-workspace session left before its end,
	// for the Study tab's Continue review; nil when there is none.
	Unfinished *UnfinishedSession `json:"unfinished,omitempty"`
}

// ReviewItem is one card or question in a review session, with the content
// needed to show and grade it.
type ReviewItem struct {
	MaterialID    string `json:"materialId"`
	MaterialTitle string `json:"materialTitle"`
	ItemID        string `json:"itemId"`
	Kind          string `json:"kind" enum:"card,question"`
	Front         string `json:"front,omitempty"`
	Back          string `json:"back,omitempty"`
	// A card's visuals, at most one per face, shown as in study.
	Image     *materialdoc.CardImage `json:"image,omitempty"`
	Film      *materialdoc.CardFilm  `json:"film,omitempty"`
	BackImage *materialdoc.CardImage `json:"backImage,omitempty"`
	BackFilm  *materialdoc.CardFilm  `json:"backFilm,omitempty"`
	Question  map[string]any         `json:"question,omitempty"`
	// Reason is why a workspace or topic session served the item (Practice,
	// board F1): never rated or changed since (new), a miss among its latest
	// answers (missed), else fading. Kept with the session's served items.
	Reason string `json:"reason,omitempty" enum:"new,missed,fading"`
}

// Why a session served an item (ReviewItem.Reason).
const (
	ReasonNew    = "new"
	ReasonMissed = "missed"
	ReasonFading = "fading"
)

// quickReviewItems caps a quick review.
const quickReviewItems = 4

// studyItem is a reviewable item read from a material's document.
type studyItem struct {
	ReviewItem
	hash string
}

// parsedItems keeps each material's items for one revision, so the Study tab
// and review parse a document again only after it changes; every content
// write bumps the revision. Items are shared: callers never modify them.
// ponytail: one process-wide map dropped when full; an LRU if it churns.
var parsedItems = struct {
	sync.Mutex
	m     map[string]parsedMaterial
	bytes int
}{m: map[string]parsedMaterial{}}

type parsedMaterial struct {
	revision int64
	items    []studyItem
	bytes    int
}

// parsedItemsBytes bounds the cache by the documents' JSON size; parsed items
// take several times that in memory (about 7.6x for a 2 MiB quiz).
const parsedItemsBytes = 32 << 20

// refused reports a quiz or set whose stored content the current rules refuse:
// the Study tab, Learning's Review tab and review sessions leave it out and
// show everything else, while opening it shows the center file error (Epo
// 2026-10-20).
func refused(err error) bool {
	return errors.Is(err, materialdoc.ErrInvalid)
}

// itemsOf is materialItems through the cache. Titles are not cached: a rename
// does not bump the revision.
func itemsOf(mt Material) ([]studyItem, error) {
	parsedItems.Lock()
	hit, ok := parsedItems.m[mt.ID]
	parsedItems.Unlock()
	if ok && hit.revision == mt.Revision {
		return hit.items, nil
	}
	items, err := materialItems(mt)
	if err != nil {
		return nil, fmt.Errorf("material %s: %w", mt.ID, err)
	}
	size := len(mt.Content)
	parsedItems.Lock()
	if old, ok := parsedItems.m[mt.ID]; ok {
		parsedItems.bytes -= old.bytes
	}
	if parsedItems.bytes+size > parsedItemsBytes {
		parsedItems.m = map[string]parsedMaterial{}
		parsedItems.bytes = 0
	}
	parsedItems.m[mt.ID] = parsedMaterial{mt.Revision, items, size}
	parsedItems.bytes += size
	parsedItems.Unlock()
	return items, nil
}

// ownTopics is a question's own topics (`topicIds`) as stored, unchecked.
func ownTopics(question map[string]any) []string {
	raw, _ := question["topicIds"].([]any)
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		if id, _ := v.(string); id != "" {
			out = append(out, id)
		}
	}
	return out
}

// questionTopics is the distinct topics a quiz's questions name as their own
// (`topicIds`), in question order and unchecked: readers keep those of the
// quiz's workspace (covers).
func questionTopics(items []studyItem) []string {
	var out []string
	for _, it := range items {
		for _, id := range ownTopics(it.Question) {
			if !slices.Contains(out, id) {
				out = append(out, id)
			}
		}
	}
	return out
}

// cachedItems is each material's items at its revision (ids to revisions):
// parsedItems' where it holds that revision, the rest loaded in one query and
// parsed. A material whose content is refused has no entry.
func (s *Store) cachedItems(ctx context.Context, revisions map[string]int64) (map[string][]studyItem, error) {
	out := make(map[string][]studyItem, len(revisions))
	var misses []string
	parsedItems.Lock()
	for id, revision := range revisions {
		if hit, ok := parsedItems.m[id]; ok && hit.revision == revision {
			out[id] = hit.items
		} else {
			misses = append(misses, id)
		}
	}
	parsedItems.Unlock()
	if len(misses) == 0 {
		return out, nil
	}
	rows, err := s.pool.Query(ctx, `SELECT `+materialCols+` FROM materials WHERE id = ANY($1)`, misses)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		mt, err := scanMaterial(rows)
		if err != nil {
			return nil, err
		}
		items, err := itemsOf(mt)
		if refused(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out[mt.ID] = items
	}
	return out, rows.Err()
}

// workspaceTopics is a workspace's topics in reading order, with their names.
type workspaceTopics struct {
	order []string
	names map[string]string
}

func (t workspaceTopics) has(id string) bool {
	_, ok := t.names[id]
	return ok
}

func (s *Store) topicsOf(ctx context.Context, wsID string) (workspaceTopics, error) {
	all, err := s.topicsIn(ctx, []string{wsID})
	return all[wsID], err
}

const studyTopicsSQL = `SELECT workspace_id, id, name FROM topics WHERE workspace_id = ANY($1) ORDER BY position, id`

func (s *Store) topicsIn(ctx context.Context, wsIDs []string) (map[string]workspaceTopics, error) {
	rows, err := s.pool.Query(ctx, studyTopicsSQL, wsIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return readStudyTopics(rows, wsIDs)
}

// Include an empty entry for every workspace without topics.
func readStudyTopics(rows pgx.Rows, wsIDs []string) (map[string]workspaceTopics, error) {
	out := make(map[string]workspaceTopics, len(wsIDs))
	for _, id := range wsIDs {
		out[id] = workspaceTopics{names: map[string]string{}}
	}
	for rows.Next() {
		var wsID, id, name string
		if err := rows.Scan(&wsID, &id, &name); err != nil {
			return out, err
		}
		t := out[wsID]
		t.order = append(t.order, id)
		t.names[id] = name
		out[wsID] = t
	}
	return out, rows.Err()
}

// topicsNamed is topicsOf only when some item names a topic of its own, the
// one case itemTopics reads them; else none, and no query.
func (s *Store) topicsNamed(ctx context.Context, wsID string, docs map[string][]studyItem) (workspaceTopics, error) {
	for _, items := range docs {
		for _, it := range items {
			if len(ownTopics(it.Question)) > 0 {
				return s.topicsOf(ctx, wsID)
			}
		}
	}
	return workspaceTopics{}, nil
}

// itemTopics is the topics an item counts toward in mastery, each fully (Epo
// 2026-11-15, todo-question-topics.md): a question's own (`topicIds`) that
// are the workspace's topics, else its quiz's (quiz; none outside topics).
// Reads take them from the current content, so changing a question's topics
// moves its past answers with them.
func itemTopics(it studyItem, quiz *string, topics workspaceTopics) []string {
	var own []string
	for _, id := range ownTopics(it.Question) {
		if topics.has(id) {
			own = append(own, id)
		}
	}
	if len(own) > 0 {
		return own
	}
	if quiz != nil {
		return []string{*quiz}
	}
	return nil
}

func materialItems(mt Material) ([]studyItem, error) {
	var out []studyItem
	base := ReviewItem{MaterialID: mt.ID}
	switch mt.Kind {
	case "flashcards":
		cards, err := materialdoc.ExtractFlashcards(mt.Content)
		if err != nil {
			return nil, err
		}
		for _, c := range cards {
			// A card with no text and no visual is a new set's placeholder.
			if c.Blank() {
				continue
			}
			it := base
			it.ItemID, it.Kind, it.Front, it.Back = c.ID, "card", c.Front, c.Back
			it.Image, it.Film, it.BackImage, it.BackFilm = c.Image, c.Film, c.BackImage, c.BackFilm
			out = append(out, studyItem{it, review.CardHash(c)})
		}
	case "quiz":
		raw, _, err := materialdoc.ExtractQuiz(mt.Content)
		if err != nil {
			return nil, err
		}
		var qs []map[string]any
		if err := json.Unmarshal(raw, &qs); err != nil {
			return nil, err
		}
		for _, q := range qs {
			id, _ := q["id"].(string)
			if id == "" {
				continue
			}
			it := base
			it.ItemID, it.Kind, it.Question = id, "question", q
			out = append(out, studyItem{it, review.QuestionHash(q)})
		}
	}
	return out, nil
}

type storedState struct {
	review.State
	hash string
}

func reviewStates(ctx context.Context, q interface {
	Query(context.Context, string, ...any) (pgx.Rows, error)
}, userID, materialID string) (map[string]storedState, error) {
	rows, err := q.Query(ctx, `SELECT item_id, item_hash, stability, difficulty, reps, lapses, fsrs_state, last_review
		FROM review_states WHERE user_id=$1 AND material_id=$2`, userID, materialID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]storedState{}
	for rows.Next() {
		var id string
		var st storedState
		if err := rows.Scan(&id, &st.hash, &st.Stability, &st.Difficulty, &st.Reps, &st.Lapses, &st.FSRSState, &st.LastReview); err != nil {
			return nil, err
		}
		out[id] = st
	}
	return out, rows.Err()
}

func (s *Store) inTx(ctx context.Context, fn func(pgx.Tx) error) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

/* ------------------------------------------------------------- settings */

func (s *Store) SetStudyPreferences(ctx context.Context, userID string, prefs StudyPreferences) error {
	_, err := s.pool.Exec(ctx, `UPDATE users SET study_preferences=$2, updated_at=now() WHERE id=$1`, userID, prefs)
	return err
}

const studyPreferencesSQL = `SELECT study_preferences FROM users WHERE id=$1`

func (s *Store) StudyPreferencesOf(ctx context.Context, userID string) (StudyPreferences, error) {
	var prefs StudyPreferences
	err := s.pool.QueryRow(ctx, studyPreferencesSQL, userID).Scan(&prefs)
	return prefs, err
}

/* ------------------------------------------------------------- progress */

func (s *Store) StudySummary(ctx context.Context, userID, wsID string, now time.Time) (StudySummary, error) {
	out := StudySummary{RecentAttempts: []Attempt{}, QuickReview: []ReviewItem{}}
	if err := s.recentAttempts(ctx, userID, wsID, &out); err != nil {
		return out, err
	}
	// Continue review: the workspace's latest whole-workspace session.
	var u UnfinishedSession
	err := s.pool.QueryRow(ctx, `SELECT rs.id, rs.workspace_id, w.name, w.icon_id, rs.group_kind,
			(SELECT count(*) FROM review_answers ra WHERE ra.session_id=rs.id), jsonb_array_length(rs.items), rs.last_answer_at
		FROM review_sessions rs JOIN workspaces w ON w.id=rs.workspace_id
		WHERE rs.user_id=$1 AND rs.workspace_id=$2 AND rs.group_kind=$3 AND rs.finished_at IS NULL
		ORDER BY rs.last_answer_at DESC LIMIT 1`, userID, wsID, GroupWorkspace).
		Scan(&u.ID, &u.WorkspaceID, &u.WorkspaceName, &u.IconID, &u.Group, &u.Answered, &u.Total, &u.LastAnswerAt)
	if err == nil {
		out.Unfinished = &u
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return out, err
	}
	prefs, err := s.StudyPreferencesOf(ctx, userID)
	if err != nil {
		return out, err
	}
	pool, err := s.reviewPool(ctx, userID, wsID, now)
	if err != nil {
		return out, err
	}
	out.Reviewable = len(pool)
	if len(pool) == 0 {
		return out, nil
	}
	history, err := s.reviewHistory(ctx, userID, pool)
	if err != nil {
		return out, err
	}
	out.QuickReview = quickReview(scoreItems(pool, history, reviewPrefsOf(prefs)))
	return out, nil
}

// recentAttempts fills the summary's latest quiz attempts.
func (s *Store) recentAttempts(ctx context.Context, userID, wsID string, out *StudySummary) error {
	rows, err := s.pool.Query(ctx, `SELECT `+attemptCols+`
		FROM attempts a JOIN materials m ON m.id=a.material_id LEFT JOIN workspaces w ON w.id=m.workspace_id
		WHERE a.user_id=$1 AND m.workspace_id=$2 AND m.trashed_at IS NULL AND m.parent_material_id IS NULL AND a.kind='quiz'
		ORDER BY a.taken_at DESC LIMIT 5`, userID, wsID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var a Attempt
		if err := rows.Scan(attemptDest(&a)...); err != nil {
			rows.Close()
			return err
		}
		if a.Topics == nil {
			a.Topics = []string{}
		}
		out.RecentAttempts = append(out.RecentAttempts, a)
	}
	rows.Close()
	return rows.Err()
}

// quickReview ranks the items a suggested review would (scoreItems, so the
// focus and item preferences apply) among those probably fading
// (suggestedRecall) and takes the top quickReviewItems. Only cards and quick
// questions enter: a question needs a single part answered by choice,
// true/false, a short answer or gaps; longer ones are left to review sessions.
func quickReview(items []scored) []ReviewItem {
	var due []scored
	for _, it := range items {
		if (it.Kind == "card" || quickQuestion(it.Question)) && it.r <= suggestedRecall {
			due = append(due, it)
		}
	}
	sort.SliceStable(due, func(i, j int) bool { return due[i].score() > due[j].score() })
	out := []ReviewItem{}
	for _, it := range due[:min(len(due), quickReviewItems)] {
		out = append(out, it.ReviewItem)
	}
	return out
}

// quickQuestion is a question short enough for the Study panel: one part, not
// inside a group.
func quickQuestion(q map[string]any) bool {
	parts, _ := q["parts"].([]any)
	if len(parts) != 1 {
		return false
	}
	p, _ := parts[0].(map[string]any)
	if _, grouped := p["group"]; grouped {
		return false
	}
	a, _ := p["answer"].(map[string]any)
	switch a["type"] {
	case "mcq", "boolean", "short", "gaps":
		return true
	}
	return false
}

// questionText is the first text block of the stem, the first part's group or
// the first part.
func questionText(q map[string]any) string {
	blocks, _ := q["stem"].([]any)
	if parts, _ := q["parts"].([]any); len(parts) > 0 {
		first, _ := parts[0].(map[string]any)
		more, _ := first["blocks"].([]any)
		blocks = append(append(append([]any{}, blocks...), questions.GroupBlocks(q, first)...), more...)
	}
	for _, raw := range blocks {
		b, _ := raw.(map[string]any)
		if text, _ := b["text"].(string); b["type"] == "text" && strings.TrimSpace(text) != "" {
			return text
		}
	}
	return ""
}

// ResetStudy clears done marks and review state for the workspace; attempts
// and the review log stay.
func (s *Store) ResetStudy(ctx context.Context, userID, wsID string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `DELETE FROM study_progress WHERE user_id=$1 AND workspace_id=$2`, userID, wsID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM review_states WHERE user_id=$1
			AND material_id IN (SELECT id FROM materials WHERE workspace_id=$2 OR (practice_workspace_id=$2 AND owner_user_id=$1))`, userID, wsID)
		return err
	})
}

// markProgressTx records practice on a workspace material that is not
// embedded. A done set stays done.
func markProgressTx(ctx context.Context, tx pgx.Tx, userID string, mt Material, state string) error {
	if mt.StudyWorkspaceID() == "" || mt.ParentMaterialID != "" {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO study_progress (user_id, workspace_id, material_id, state) VALUES ($1,$2,$3,$4)
		ON CONFLICT (user_id, material_id)
		DO UPDATE SET state=CASE WHEN study_progress.state='done' THEN 'done' ELSE EXCLUDED.state END, updated_at=now()`,
		userID, mt.StudyWorkspaceID(), mt.ID, state)
	return err
}

/* --------------------------------------------------------------- review */

// rateTx rates one item against its current content and logs the rating.
func rateTx(ctx context.Context, tx pgx.Tx, userID string, it studyItem, prev map[string]storedState, r review.Rating, now time.Time) error {
	var last *review.State
	if st, ok := prev[it.ItemID]; ok && st.hash == it.hash {
		last = &st.State
	}
	next := review.Rate(last, r, now)
	if _, err := tx.Exec(ctx, `INSERT INTO review_states
		(user_id, material_id, item_id, item_hash, stability, difficulty, reps, lapses, fsrs_state, last_review)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
		ON CONFLICT (user_id, material_id, item_id) DO UPDATE SET item_hash=EXCLUDED.item_hash,
			stability=EXCLUDED.stability, difficulty=EXCLUDED.difficulty, reps=EXCLUDED.reps,
			lapses=EXCLUDED.lapses, fsrs_state=EXCLUDED.fsrs_state, last_review=EXCLUDED.last_review`,
		userID, it.MaterialID, it.ItemID, it.hash, next.Stability, next.Difficulty, next.Reps, next.Lapses, next.FSRSState, next.LastReview); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO review_log (user_id, material_id, item_id, rating, reviewed_at) VALUES ($1,$2,$3,$4,$5)`,
		userID, it.MaterialID, it.ItemID, int(r), now)
	return err
}

// Rating is a flashcard rating (1-4) or a question score (0-1); exactly one
// is set.
type Rating struct {
	MaterialID string
	ItemID     string
	Rating     *int
	Score      *float64
	// Session records the answer in its review session, when it has one.
	Session *SessionAnswer
	// Attempt records a card's rating in its flashcard attempt, when it has one.
	Attempt *FlashcardAttemptRef
	// Graded and Answers are a question check's graded copy and the learner's
	// answers, logged as answer events.
	Graded  map[string]any
	Answers map[string]any
}

// FlashcardAttemptRef is the flashcard attempt a rating belongs to, minted by
// the browser when studying a set begins.
type FlashcardAttemptRef struct {
	ID        string
	StartedAt time.Time
}

// ErrFlashcardAttempt refuses a rating whose attempt is another user's, another
// set's or a quiz attempt.
var ErrFlashcardAttempt = errors.New("the attempt belongs to another set")

// RateItem records one review rating and the progress it implies.
func (s *Store) RateItem(ctx context.Context, userID string, in Rating, now time.Time) error {
	mt, err := s.GetMaterial(ctx, in.MaterialID)
	if err != nil {
		return err
	}
	// A set or quiz embedded in a note records nothing.
	if mt.ParentMaterialID != "" {
		return ErrStudyEmbedded
	}
	items, err := itemsOf(mt)
	if err != nil {
		return err
	}
	var target *studyItem
	for i := range items {
		if items[i].ItemID == in.ItemID {
			target = &items[i]
		}
	}
	if target == nil {
		return ErrNotFound
	}
	var r review.Rating
	switch {
	case target.Kind == "card" && in.Rating != nil:
		r = review.Rating(*in.Rating)
	case target.Kind == "question" && in.Score != nil:
		r = review.ScoreRating(*in.Score)
	default:
		return ErrStudyRating
	}
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if err := lockWorkspaceKeyShareTx(ctx, tx, mt.StudyWorkspaceID()); err != nil {
			return err
		}
		// Writing attempt history or answer events takes the account lock
		// first, as a quiz attempt does, so a suspended or purged account
		// records none.
		if in.Attempt != nil || in.Graded != nil {
			if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
				return err
			}
		}
		if err := lockRating(ctx, tx, userID, mt.ID); err != nil {
			return err
		}
		// Before the rating, which would count as the key seen.
		if in.Graded != nil {
			if err := logAnswerTx(ctx, tx, userID, mt, in.Graded, in.Answers, answerSourceReview, "", now); err != nil {
				return err
			}
		}
		prev, err := reviewStates(ctx, tx, userID, mt.ID)
		if err != nil {
			return err
		}
		if err := rateTx(ctx, tx, userID, *target, prev, r, now); err != nil {
			return err
		}
		if in.Session != nil {
			if err := recordAnswerTx(ctx, tx, userID, mt, *target, r, in.Session, now); err != nil {
				return err
			}
		}
		if in.Attempt != nil && target.Kind == "card" && mt.WorkspaceID != "" {
			if err := recordCardTx(ctx, tx, userID, mt, *target, int(r), *in.Attempt, now); err != nil {
				return err
			}
		}
		// Done once every current card or question has been rated: a review
		// that brings a new item marks its quiz or set started, not read. A
		// quiz finished in one attempt is done by its check instead.
		state := "done"
		prev[target.ItemID] = storedState{hash: target.hash}
		for _, it := range items {
			if st, ok := prev[it.ItemID]; !ok || st.hash != it.hash {
				state = "started"
				break
			}
		}
		return markProgressTx(ctx, tx, userID, mt, state)
	})
}

// ReviewQuestion returns one question of a quiz, in full, for grading a review
// check, with the quiz's workspace. A card is ErrStudyRating: cards take a
// rating.
func (s *Store) ReviewQuestion(ctx context.Context, materialID, itemID string) (map[string]any, string, error) {
	mt, err := s.GetMaterial(ctx, materialID)
	if err != nil {
		return nil, "", err
	}
	items, err := itemsOf(mt)
	if err != nil {
		return nil, "", err
	}
	for _, it := range items {
		if it.ItemID != itemID {
			continue
		}
		if it.Kind != "question" {
			return nil, "", ErrStudyRating
		}
		return it.Question, mt.WorkspaceID, nil
	}
	return nil, "", ErrNotFound
}

// ErrStudyRating means a card got a score or a question got a button rating.
var ErrStudyRating = errors.New("cards take a rating and questions take a score")

// ErrStudyEmbedded refuses a rating of a set or quiz embedded in a note, which
// records nothing.
var ErrStudyEmbedded = errors.New("embedded quizzes and flashcards record nothing")

// lockRating serializes one user's ratings of one material, so ratings of a
// set's last cards made at once still see each other and mark it done, and a
// quiz check and a review rating of the same question do not lose a review.
func lockRating(ctx context.Context, tx pgx.Tx, userID, materialID string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, "study-rating:"+userID+":"+materialID)
	return err
}

// rateQuestionTx rates a checked question of a workspace quiz from its
// awarded marks and marks the quiz done. A question with no marks, one no
// longer in the quiz, or one the learner left wholly blank is not rated: a
// skip says nothing about recall. Embedded and standalone quizzes record
// nothing. The caller holds lockRating.
func rateQuestionTx(ctx context.Context, tx pgx.Tx, userID string, mt Material, q, given map[string]any, now time.Time, keySeen bool) error {
	if mt.Kind != "quiz" || mt.StudyWorkspaceID() == "" || mt.ParentMaterialID != "" {
		return nil
	}
	items, err := itemsOf(mt)
	if err != nil {
		return err
	}
	id, _ := q["id"].(string)
	score, scored := review.QuestionScore(q)
	for _, it := range items {
		if it.ItemID != id || !scored || keySeen || questions.Blank(q, given) {
			continue
		}
		prev, err := reviewStates(ctx, tx, userID, mt.ID)
		if err != nil {
			return err
		}
		if err := rateTx(ctx, tx, userID, it, prev, review.ScoreRating(score), now); err != nil {
			return err
		}
	}
	return markProgressTx(ctx, tx, userID, mt, "done")
}

type ranked struct {
	studyItem
	r          float64
	lapses     int
	reps       int
	lastReview time.Time
	// topicIDs are the topics the item counts toward (itemTopics), none
	// outside topics.
	topicIDs []string
}

const ratedMaterialsSQL = `SELECT w.id, m.id, m.title, m.revision, COALESCE(m.topic_id, m.practice_topic_id), rs.item_id, rs.item_hash,
			rs.stability, rs.difficulty, rs.reps, rs.lapses, rs.fsrs_state, rs.last_review
		FROM unnest($2::text[]) w(id)
		JOIN materials m ON m.workspace_id=w.id OR (m.practice_workspace_id=w.id AND m.owner_user_id=$1)
		JOIN review_states rs ON rs.material_id=m.id AND rs.user_id=$1
		WHERE m.kind IN ('quiz','flashcards') AND m.trashed_at IS NULL
			AND m.parent_material_id IS NULL AND m.assignment_id IS NULL
			AND workspace_item_visible(` + materialHiddenSQL + `, m.workspace_id, $1)
		ORDER BY m.position, m.created_at, m.id`

type ratedMaterial struct {
	workspace, id, title string
	revision             int64
	topicID              *string
	states               map[string]storedState
}

func readRatedMaterials(rows pgx.Rows) ([]*ratedMaterial, error) {
	var order []*ratedMaterial
	byID := map[[2]string]*ratedMaterial{}
	for rows.Next() {
		var wsID, id, title, itemID string
		var revision int64
		var topicID *string
		var st storedState
		if err := rows.Scan(&wsID, &id, &title, &revision, &topicID, &itemID, &st.hash, &st.Stability, &st.Difficulty, &st.Reps, &st.Lapses, &st.FSRSState, &st.LastReview); err != nil {
			return nil, err
		}
		key := [2]string{wsID, id}
		rm := byID[key]
		if rm == nil {
			rm = &ratedMaterial{workspace: wsID, id: id, title: title, revision: revision, topicID: topicID, states: map[string]storedState{}}
			byID[key] = rm
			order = append(order, rm)
		}
		rm.states[itemID] = st
	}
	return order, rows.Err()
}

// reviewPool is every rated item of the quizzes and sets not trashed or
// embedded whose content still matches what was rated, least retained first. Only rated materials are read, in one query, and a
// document is loaded and parsed only when the cache misses its revision.
func (s *Store) reviewPool(ctx context.Context, userID, wsID string, now time.Time) ([]ranked, error) {
	rows, err := s.pool.Query(ctx, ratedMaterialsSQL, userID, []string{wsID})
	if err != nil {
		return nil, err
	}
	order, err := readRatedMaterials(rows)
	rows.Close()
	if err != nil {
		return nil, err
	}
	docs, err := s.cachedItems(ctx, ratedRevisions(order))
	if err != nil {
		return nil, err
	}
	// One workspace reads its topics only when a question names its own.
	topics, err := s.topicsNamed(ctx, wsID, docs)
	if err != nil {
		return nil, err
	}
	pools, err := reviewPools(map[string]workspaceTopics{wsID: topics}, now, order, docs)
	return pools[wsID], err
}

func ratedRevisions(order []*ratedMaterial) map[string]int64 {
	revisions := make(map[string]int64, len(order))
	for _, rm := range order {
		revisions[rm.id] = rm.revision
	}
	return revisions
}

// reviewPools ranks each workspace's rated items from documents already read.
// The caller reads the topics of every workspace in order.
func reviewPools(topicsByWS map[string]workspaceTopics, now time.Time, order []*ratedMaterial, docs map[string][]studyItem) (map[string][]ranked, error) {
	out := map[string][]ranked{}
	for _, rm := range order {
		topics, ok := topicsByWS[rm.workspace]
		if !ok {
			return nil, fmt.Errorf("review pool: no topics read for workspace %s", rm.workspace)
		}
		all := out[rm.workspace]
		for _, it := range docs[rm.id] {
			if st, ok := rm.states[it.ItemID]; ok && st.hash == it.hash {
				it.MaterialTitle = rm.title
				all = append(all, ranked{studyItem: it, r: review.Retrievability(st.State, now), lapses: st.Lapses, reps: st.Reps, lastReview: st.LastReview, topicIDs: itemTopics(it, rm.topicID, topics)})
			}
		}
		out[rm.workspace] = all
	}
	for _, all := range out {
		sort.SliceStable(all, func(i, j int) bool { return all[i].r < all[j].r })
	}
	return out, nil
}

// newPool is every item of the workspace's quizzes and sets (not trashed or
// embedded) the user has never rated, or whose content changed since its rating, in reading order:
// topics in order, then unfiled, each by position, newest first on ties.
// Only a new manual session reads it: it parses every quiz and set in scope
// (through the cache), which the overview and the Study page never do.
func (s *Store) newPool(ctx context.Context, userID, wsID string) ([]ranked, error) {
	type quizMaterial struct {
		id, title string
		revision  int64
		topicID   *string
	}
	rows, err := s.pool.Query(ctx, `SELECT m.id, m.title, m.revision, COALESCE(m.topic_id, m.practice_topic_id) FROM materials m
		LEFT JOIN topics c ON c.id=COALESCE(m.topic_id, m.practice_topic_id)
		WHERE (m.workspace_id=$2 OR (m.practice_workspace_id=$2 AND m.owner_user_id=$1)) AND m.kind IN ('quiz','flashcards') AND m.trashed_at IS NULL
			AND m.parent_material_id IS NULL AND m.assignment_id IS NULL
			AND workspace_item_visible(`+materialHiddenSQL+`, m.workspace_id, $1)
		ORDER BY c.id IS NULL, c.position, m.position, m.created_at DESC, m.id`, userID, wsID)
	if err != nil {
		return nil, err
	}
	var order []*quizMaterial
	for rows.Next() {
		qm := &quizMaterial{}
		if err := rows.Scan(&qm.id, &qm.title, &qm.revision, &qm.topicID); err != nil {
			rows.Close()
			return nil, err
		}
		order = append(order, qm)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(order) == 0 {
		return nil, nil
	}
	ids := make([]string, 0, len(order))
	revisions := make(map[string]int64, len(order))
	for _, qm := range order {
		ids = append(ids, qm.id)
		revisions[qm.id] = qm.revision
	}
	docs, err := s.cachedItems(ctx, revisions)
	if err != nil {
		return nil, err
	}
	topics, err := s.topicsNamed(ctx, wsID, docs)
	if err != nil {
		return nil, err
	}
	rated := map[string]string{}
	rows, err = s.pool.Query(ctx, `SELECT material_id, item_id, item_hash FROM review_states
		WHERE user_id=$1 AND material_id = ANY($2)`, userID, ids)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var materialID, itemID, hash string
		if err := rows.Scan(&materialID, &itemID, &hash); err != nil {
			rows.Close()
			return nil, err
		}
		rated[materialID+"/"+itemID] = hash
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	var out []ranked
	for _, qm := range order {
		for _, it := range docs[qm.id] {
			if hash, ok := rated[qm.id+"/"+it.ItemID]; ok && hash == it.hash {
				continue
			}
			it.MaterialTitle = qm.title
			out = append(out, ranked{studyItem: it, topicIDs: itemTopics(it, qm.topicID, topics)})
		}
	}
	return out, nil
}

// recordCardTx adds one rating of a workspace set's card to its flashcard
// attempt, creating the attempt with its first rating. Cards keep the order
// they were first rated in, with their faces as studied; the score counts
// cards whose first rating is Good or Easy. The caller holds lockRating, so
// one attempt's ratings never race.
func recordCardTx(ctx context.Context, tx pgx.Tx, userID string, mt Material, card studyItem, rating int, ref FlashcardAttemptRef, now time.Time) error {
	var owner, kind string
	var materialID *string
	var raw []byte
	err := tx.QueryRow(ctx, `SELECT user_id, kind, material_id, questions FROM attempts WHERE id=$1`, ref.ID).
		Scan(&owner, &kind, &materialID, &raw)
	exists := err == nil
	if err != nil && !isNoRows(err) {
		return err
	}
	if exists && (owner != userID || kind != "flashcards" || materialID == nil || *materialID != mt.ID) {
		return ErrFlashcardAttempt
	}
	var cards []AttemptCard
	if exists {
		if err := json.Unmarshal(raw, &cards); err != nil {
			return err
		}
	}
	found := false
	for i := range cards {
		if cards[i].ID == card.ItemID {
			cards[i].Ratings = append(cards[i].Ratings, rating)
			found = true
		}
	}
	if !found {
		cards = append(cards, AttemptCard{ID: card.ItemID, Front: card.Front, Back: card.Back, Image: card.Image, Film: card.Film,
			BackImage: card.BackImage, BackFilm: card.BackFilm, Ratings: []int{rating}})
	}
	good := 0
	for _, c := range cards {
		if c.Ratings[0] >= int(review.Good) {
			good++
		}
	}
	total := len(cards)
	pct := good * 100 / total
	encoded, err := json.Marshal(cards)
	if err != nil {
		return err
	}
	if exists {
		_, err = tx.Exec(ctx, `UPDATE attempts SET questions=$2, correct=$3, total=$4, pct=$5, taken_at=$6 WHERE id=$1`,
			ref.ID, encoded, good, total, pct, now)
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO attempts (id, material_id, workspace_id, user_id, kind, quiz_name, workspace_name, topics, correct, total, pct, started_at, taken_at, answers, questions)
		VALUES ($1,$2,$3,$4,'flashcards',$5,$6,'{}',$7,$8,$9,$10,$11,'{}',$12)`,
		ref.ID, mt.ID, mt.WorkspaceID, userID, mt.Title, mt.WorkspaceName, good, total, pct, startedBefore(&ref.StartedAt, now), now, encoded)
	return err
}

// ItemAttempts is one quiz or set with its size (questions or cards), the
// user's attempt count and latest attempts, newest first, for the Study
// progress page.
type ItemAttempts struct {
	MaterialID string    `json:"materialId"`
	Size       int       `json:"size"`
	Count      int       `json:"count"`
	Recent     []Attempt `json:"recent" nullable:"false"`
	// questionTopics is a quiz's questions' own topics (questionTopics).
	questionTopics []string
}

// Keep the snapshots (including keys, drawings and card faces) in Postgres.
// A multipart question contributes one square. Cards use the first rating,
// just like the attempt score.
const attemptOutcomesSQL = `ARRAY(
  SELECT CASE WHEN a.kind='flashcards' THEN
    CASE WHEN (item->'ratings'->>0)::int >= 3 THEN 'right' ELSE 'wrong' END
  ELSE (
    SELECT CASE
      WHEN COALESCE(sum((part->>'marks')::numeric),0)=0 THEN 'unattempted'
      WHEN sum((part->>'awarded')::numeric) >= sum((part->>'marks')::numeric) THEN 'right'
      WHEN sum((part->>'awarded')::numeric)>0 THEN 'partial'
      ELSE 'wrong' END
    FROM jsonb_array_elements(item->'parts') part
  ) END
  FROM jsonb_array_elements(a.questions) WITH ORDINALITY AS checked(item, pos)
  ORDER BY pos)`

// itemRecentAttempts is how many attempts the progress page lists per item;
// the rest are in All results.
const itemRecentAttempts = 3

// WorkspaceAttempts returns every quiz and set of the workspace that is
// neither trashed nor embedded, with the user's attempts of it.
func (s *Store) WorkspaceAttempts(ctx context.Context, userID, wsID string) ([]ItemAttempts, error) {
	sizes, err := s.itemCounts(ctx, userID, wsID)
	if err != nil {
		return nil, err
	}
	out := make([]ItemAttempts, 0, len(sizes))
	index := map[string]int{}
	for _, it := range sizes {
		index[it.MaterialID] = len(out)
		out = append(out, ItemAttempts{MaterialID: it.MaterialID, Size: it.Size, Recent: []Attempt{}})
	}
	rows, err := s.pool.Query(ctx, `SELECT x.n, `+attemptCols+`, `+attemptOutcomesSQL+` FROM (
			SELECT a.id, count(*) OVER (PARTITION BY a.material_id) AS n,
				row_number() OVER (PARTITION BY a.material_id ORDER BY a.taken_at DESC, a.id) AS rn
			FROM attempts a JOIN materials m ON m.id=a.material_id
			WHERE a.user_id=$1 AND (m.workspace_id=$2 OR (m.practice_workspace_id=$2 AND m.owner_user_id=$1))
		) x JOIN attempts a ON a.id=x.id JOIN materials m ON m.id=a.material_id JOIN workspaces w ON w.id=$2
		WHERE x.rn <= $3 ORDER BY a.taken_at DESC, a.id`, userID, wsID, itemRecentAttempts)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n int
		var a Attempt
		if err := rows.Scan(append(append([]any{&n}, attemptDest(&a)...), &a.Outcomes)...); err != nil {
			return nil, err
		}
		i, ok := index[*a.MaterialID]
		if !ok {
			continue // trashed or embedded
		}
		if a.Topics == nil {
			a.Topics = []string{}
		}
		out[i].Count = n
		out[i].Recent = append(out[i].Recent, a)
	}
	return out, rows.Err()
}

const studyMaterialIDsSQL = `SELECT w.id, m.id, m.revision
		FROM unnest($1::text[]) w(id)
		JOIN materials m ON m.workspace_id=w.id OR (m.practice_workspace_id=w.id AND m.owner_user_id=$2)
		WHERE m.kind IN ('quiz','flashcards') AND m.trashed_at IS NULL AND m.parent_material_id IS NULL AND m.assignment_id IS NULL
			AND workspace_item_visible(` + materialHiddenSQL + `, m.workspace_id, $2)`

type studyMaterialIDs struct {
	ids       map[string][]string
	revisions map[string]int64
}

func (m *studyMaterialIDs) scan(rows pgx.Rows) error {
	m.ids = map[string][]string{}
	m.revisions = map[string]int64{}
	for rows.Next() {
		var wsID, id string
		var revision int64
		if err := rows.Scan(&wsID, &id, &revision); err != nil {
			return err
		}
		m.ids[wsID] = append(m.ids[wsID], id)
		m.revisions[id] = revision
	}
	return rows.Err()
}

// itemCounts is each untrashed, non-embedded quiz's and set's question or
// card count, parsing only documents whose revision
// the item cache does not hold; hidden ones only for owners and editors.
func (s *Store) itemCounts(ctx context.Context, userID, wsID string) ([]ItemAttempts, error) {
	rows, err := s.pool.Query(ctx, studyMaterialIDsSQL, []string{wsID}, userID)
	if err != nil {
		return nil, err
	}
	var materials studyMaterialIDs
	err = materials.scan(rows)
	rows.Close()
	if err != nil {
		return nil, err
	}
	docs, err := s.cachedItems(ctx, materials.revisions)
	if err != nil {
		return nil, err
	}
	return itemCountsIn(materials, docs)[wsID], nil
}

// itemCountsIn is itemCounts per workspace, from documents already read.
func itemCountsIn(materials studyMaterialIDs, docs map[string][]studyItem) map[string][]ItemAttempts {
	out := make(map[string][]ItemAttempts, len(materials.ids))
	for wsID, ids := range materials.ids {
		for _, id := range ids {
			if items, ok := docs[id]; ok {
				out[wsID] = append(out[wsID], ItemAttempts{MaterialID: id, Size: len(items), questionTopics: questionTopics(items)})
			}
		}
	}
	return out
}
