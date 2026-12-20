package store

import (
	"context"
	"errors"
	"maps"
	"slices"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/review"
)

// Learning's Overview (todo-learning-page.md, Epo 2026-11-04): what to do next
// across every workspace the user studies in, and how each stands. Every row
// comes from a stated rule; nothing here calls a model.

const (
	// learningRows caps What to do next, and learningPractice the practice
	// rows in it; suggestions fill what is left.
	learningRows     = 4
	learningPractice = 3
	// learningStartWindow is how recently a workspace must have been opened or
	// practised for its next new quiz or set to be offered.
	learningStartWindow = 30 * 24 * time.Hour

	LearningStart  = "start"
	LearningReview = "review"
)

// LearningRow is one row of What to do next: a start row opens MaterialID; a
// review row starts Suggestion.
type LearningRow struct {
	Kind          string `json:"kind" enum:"start,review"`
	WorkspaceID   string `json:"workspaceId"`
	WorkspaceName string `json:"workspaceName"`
	IconID        string `json:"iconId"`
	// IconAsset is the workspace's custom icon, signed into IconImageURL.
	IconAsset    string  `json:"-"`
	IconImageURL string  `json:"iconImageUrl,omitempty" readOnly:"true" doc:"A custom icon's image, an hour-stable link; absent for a catalog icon"`
	MaterialID   *string `json:"materialId,omitempty"`
	MaterialKind string  `json:"materialKind,omitempty" enum:"quiz,flashcards,"`
	Title        string  `json:"title,omitempty"`
	// Total is a start row's size.
	Total      int               `json:"total"`
	Suggestion *ReviewSuggestion `json:"suggestion,omitempty"`
}

// LearningLabelCount is how many of a workspace's topics hold a label.
type LearningLabelCount struct {
	Label string `json:"label" enum:"not_started,attempted,needs_practice,familiar,proficient,mastered"`
	Count int    `json:"count"`
}

// LearningSession is a book on the weekly shelf. The browser places it on
// the learner's local calendar by its History timestamp.
type LearningSession struct {
	At   time.Time   `json:"at"`
	Kind HistoryKind `json:"kind" enum:"revision,quiz,flashcards"`
}

// LearningWorkspace is one row of Workspaces.
type LearningWorkspace struct {
	CoverColor     string               `json:"coverColor,omitempty" doc:"Base colour of the chosen cover. Omitted for default artwork."`
	IsClass        bool                 `json:"isClass,omitempty"`
	RecentSessions []LearningSession    `json:"recentSessions,omitempty" doc:"Recent workspace practice, one per History row, newest first."`
	WorkspaceID    string               `json:"workspaceId"`
	Name           string               `json:"name"`
	IconID         string               `json:"iconId"`
	IconAsset      string               `json:"-"`
	IconImageURL   string               `json:"iconImageUrl,omitempty" readOnly:"true" doc:"A custom icon's image, an hour-stable link; absent for a catalog icon"`
	Labels         []LearningLabelCount `json:"labels" nullable:"false"`
	// Tried of Items: rated items with their current content, of all items.
	Tried           int        `json:"tried"`
	Items           int        `json:"items"`
	LastPractisedAt *time.Time `json:"lastPractisedAt,omitempty"`
}

// LearningTeach is a class the user owns or edits: nothing of it is studied
// here, the row only opens its Members.
type LearningTeach struct {
	WorkspaceID  string `json:"workspaceId"`
	Name         string `json:"name"`
	IconID       string `json:"iconId"`
	IconAsset    string `json:"-"`
	IconImageURL string `json:"iconImageUrl,omitempty" readOnly:"true" doc:"A custom icon's image, an hour-stable link; absent for a catalog icon"`
	Members      int    `json:"members"`
}

// LearningOverview is the Overview tab.
type LearningOverview struct {
	Next       []LearningRow       `json:"next" nullable:"false"`
	Workspaces []LearningWorkspace `json:"workspaces" nullable:"false"`
	Teaches    []LearningTeach     `json:"teaches" nullable:"false"`
}

type learningWorkspace struct {
	id, name, iconID, iconAsset, coverColor string
	isClass                                 bool
	joined                                  bool // owner or member, not a link or public visitor
	lastPractised                           *time.Time
	lastVisit                               *time.Time
	sizes                                   map[string]int
	studyBytes                              int64
}

// Use stored JSON bytes as in the parsed item cache. Include removed quizzes
// because their answers can still contribute to standings. An oversized
// workspace keeps its own batch so we never split its scoring.
func learningBatches(scope []*learningWorkspace) [][]string {
	var batches [][]string
	var bytes int64
	for _, ws := range scope {
		if len(batches) == 0 || len(batches[len(batches)-1]) == 10 || bytes+ws.studyBytes > parsedItemsBytes {
			batches = append(batches, nil)
			bytes = 0
		}
		i := len(batches) - 1
		batches[i] = append(batches[i], ws.id)
		bytes += ws.studyBytes
	}
	return batches
}

// batchDocs is the study documents one batch has read through the item cache,
// with the revision each was read at; a refused one holds no items. A batch
// can be as large as the cache, which other requests may empty at any time,
// so its counts, review pools and standings read each document once rather
// than asking the cache again and parsing it a second time.
type batchDocs struct {
	revisions map[string]int64
	items     map[string][]studyItem
}

// readBatchDocs adds the revisions the batch has not read yet.
func (s *Store) readBatchDocs(ctx context.Context, b *batchDocs, revisions map[string]int64) error {
	missing := map[string]int64{}
	for id, revision := range revisions {
		if read, ok := b.revisions[id]; !ok || read != revision {
			missing[id] = revision
		}
	}
	items, err := s.cachedItems(ctx, missing)
	if err != nil {
		return err
	}
	for id, revision := range missing {
		b.revisions[id] = revision
		if it, ok := items[id]; ok {
			b.items[id] = it
		} else {
			delete(b.items, id)
		}
	}
	return nil
}

// learningScope splits the user's workspaces: those they study in, and the
// classes they own or edit. A link or public visitor counts once they have
// practised there.
func (s *Store) learningScope(ctx context.Context, userID string) ([]*learningWorkspace, []LearningTeach, error) {
	rows, err := s.pool.Query(ctx, `SELECT w.id, w.name, w.icon_id, COALESCE(w.icon_asset_id, ''), COALESCE(w.cover->>'color',''), w.kind, COALESCE(wm.role,''), w.user_id=$1,
			(SELECT max(sp.updated_at) FROM study_progress sp WHERE sp.user_id=$1 AND sp.workspace_id=w.id),
			(SELECT v.opened_at FROM workspace_visits v WHERE v.user_id=$1 AND v.workspace_id=w.id),
			(SELECT count(*) FROM workspace_members m WHERE m.workspace_id=w.id AND m.role='viewer'),
			(SELECT COALESCE(sum(m.size_bytes),0) FROM materials m
			 WHERE (m.workspace_id=w.id OR (m.practice_workspace_id=w.id AND m.owner_user_id=$1))
			 AND m.kind IN ('quiz','flashcards') AND m.parent_material_id IS NULL)
		FROM workspaces w
		JOIN users owner ON owner.id=w.user_id
		LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=$1
		WHERE owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL
			AND (owner.suspended_at IS NULL OR owner.id=$1)
			AND w.id IN (
				SELECT id FROM workspaces WHERE user_id=$1
				UNION ALL SELECT workspace_id FROM workspace_members WHERE user_id=$1
				UNION ALL SELECT workspace_id FROM study_progress WHERE user_id=$1
			)
		ORDER BY w.name, w.id`, userID)
	if err != nil {
		return nil, nil, err
	}
	type row struct {
		ws      learningWorkspace
		kind    WorkspaceKind
		role    WorkspaceRole
		owner   bool
		members int
	}
	var all []row
	for rows.Next() {
		var r row
		if err := rows.Scan(&r.ws.id, &r.ws.name, &r.ws.iconID, &r.ws.iconAsset, &r.ws.coverColor, &r.kind, &r.role, &r.owner,
			&r.ws.lastPractised, &r.ws.lastVisit, &r.members, &r.ws.studyBytes); err != nil {
			rows.Close()
			return nil, nil, err
		}
		all = append(all, r)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}
	out := []*learningWorkspace{}
	teaches := []LearningTeach{}
	for i := range all {
		r := &all[i]
		if r.owner {
			r.role = RoleOwner
		}
		r.ws.isClass = r.kind == WorkspaceClass
		r.ws.joined = r.role != ""
		if r.role == "" {
			// A visitor: access can end after progress was recorded.
			effective, err := s.WorkspaceEffectiveRole(ctx, userID, r.ws.id)
			if errors.Is(err, ErrNotFound) || errors.Is(err, ErrForbidden) {
				continue
			}
			if err != nil {
				return nil, nil, err
			}
			r.role = effective
		}
		if r.ws.isClass && RoleCanEdit(r.role) {
			if r.ws.joined {
				teaches = append(teaches, LearningTeach{WorkspaceID: r.ws.id, Name: r.ws.name, IconID: r.ws.iconID, IconAsset: r.ws.iconAsset, Members: r.members})
			}
			continue
		}
		out = append(out, &r.ws)
	}
	return out, teaches, nil
}

// LearningOverview reads the Overview tab.
func (s *Store) LearningOverview(ctx context.Context, userID string, now time.Time) (LearningOverview, error) {
	out := LearningOverview{Next: []LearningRow{}, Workspaces: []LearningWorkspace{}}
	scope, teaches, err := s.learningScope(ctx, userID)
	if err != nil {
		return out, err
	}
	out.Teaches = teaches
	if len(scope) == 0 {
		return out, nil
	}
	var prefs ReviewPrefs
	var topicsByWs map[string]workspaceTopics
	var suggestions []ReviewSuggestion
	byID := make(map[string]*learningWorkspace, len(scope))
	ids := make([]string, 0, len(scope))
	for _, ws := range scope {
		ids = append(ids, ws.id)
		byID[ws.id] = ws
	}
	// Fetch shared settings and topics once, alongside the first bounded
	// group of material IDs. Never hold the batch connection for cache misses.
	for index, batchIDs := range learningBatches(scope) {
		var batch pgx.Batch
		if index == 0 {
			batch.Queue(studyPreferencesSQL, userID).QueryRow(func(row pgx.Row) error {
				var raw StudyPreferences
				if err := row.Scan(&raw); err != nil {
					return err
				}
				// Suggestions start the topic session's dialog, which holds
				// questions only, as on Practice and the Dashboard (Epo 2026-11-04).
				prefs = reviewPrefsOf(raw)
				prefs.Items = "quiz"
				return nil
			})
			batch.Queue(studyTopicsSQL, ids).Query(func(rows pgx.Rows) error {
				var err error
				topicsByWs, err = readStudyTopics(rows, ids)
				return err
			})
		}
		var materials studyMaterialIDs
		var rated []*ratedMaterial
		batch.Queue(studyMaterialIDsSQL, batchIDs, userID).Query(materials.scan)
		batch.Queue(ratedMaterialsSQL, userID, batchIDs).Query(func(rows pgx.Rows) error {
			var err error
			rated, err = readRatedMaterials(rows)
			return err
		})
		if err := s.pool.SendBatch(ctx, &batch).Close(); err != nil {
			return out, err
		}
		// Counts and review pools share one read of each document.
		docs := batchDocs{revisions: map[string]int64{}, items: map[string][]studyItem{}}
		revisions := ratedRevisions(rated)
		maps.Copy(revisions, materials.revisions)
		if err := s.readBatchDocs(ctx, &docs, revisions); err != nil {
			return out, err
		}
		countsByWS := itemCountsIn(materials, docs.items)
		pools, err := reviewPools(topicsByWs, now, rated, docs.items)
		if err != nil {
			return out, err
		}
		var active []string
		totals := make(map[string]int, len(batchIDs))
		var practised [][]ranked
		for _, id := range batchIDs {
			ws := byID[id]
			counts := countsByWS[ws.id]
			ws.sizes = make(map[string]int, len(counts))
			for _, c := range counts {
				ws.sizes[c.MaterialID] = c.Size
				totals[id] += c.Size
			}
			if totals[id] > 0 {
				active = append(active, ws.id)
			}
			if ws.lastPractised != nil {
				practised = append(practised, pools[ws.id])
			}
		}
		standings, history, err := s.learningProgress(ctx, userID, active, topicsByWs, now, practised, &docs)
		if err != nil {
			return out, err
		}
		for _, id := range active {
			ws := byID[id]
			out.Workspaces = append(out.Workspaces, learningWorkspaceRow(ws, standings[id], len(pools[id]), totals[id]))
		}
		for _, id := range batchIDs {
			ws := byID[id]
			if ws.lastPractised == nil {
				continue
			}
			pool := pools[ws.id]
			for _, sg := range groupSuggestions(scoreItems(pool, history, prefs), history, interest(now.Sub(*ws.lastPractised))) {
				sg.WorkspaceID, sg.WorkspaceName, sg.IconID = ws.id, ws.name, ws.iconID
				suggestions = append(suggestions, sg)
			}
		}
	}
	practice, err := s.learningActivity(ctx, userID, scope, byID, now, out.Workspaces)
	if err != nil {
		return out, err
	}
	sort.SliceStable(out.Workspaces, func(i, j int) bool {
		a, b := out.Workspaces[i].LastPractisedAt, out.Workspaces[j].LastPractisedAt
		return b == nil && a != nil || a != nil && b != nil && a.After(*b)
	})
	// What was left partway is Continue's, above (Epo 2026-11-13).
	if len(practice) > learningPractice {
		practice = practice[:learningPractice]
	}
	out.Next = append(out.Next, practice...)
	continuing, err := s.ContinueRows(ctx, userID, "", now)
	if err != nil {
		return out, err
	}
	if err := s.learningSuggestions(ctx, &out, suggestions, continuing); err != nil {
		return out, err
	}
	for i := range out.Next {
		ws := byID[out.Next[i].WorkspaceID]
		out.Next[i].IconID, out.Next[i].IconAsset = ws.iconID, ws.iconAsset
	}
	return out, nil
}

// Load the two inputs for standings and the recent ratings together. These
// reads need neither the decoded quiz contents nor one another's results.
// Standings reuse the batch's documents and read only the quizzes counts
// leave out (trashed, assigned or hidden from the user).
func (s *Store) learningProgress(ctx context.Context, userID string, active []string, topics map[string]workspaceTopics, now time.Time, practised [][]ranked, docs *batchDocs) (map[string][]SummaryTopic, map[string][]review.Rating, error) {
	var batch pgx.Batch
	var in standingInputs
	users := []string{userID}
	if len(active) > 0 {
		batch.Queue(standingQuizzesSQL, active, users).Query(in.readQuizzes)
		batch.Queue(standingAnswersSQL, active, users).Query(in.readAnswers)
	}
	history := map[string][]review.Rating{}
	if ids := ratedIDs(practised); len(ids) > 0 {
		batch.Queue(reviewHistorySQL, userID, ids).Query(func(rows pgx.Rows) error { return readReviewHistory(rows, history) })
	}
	if batch.Len() == 0 {
		return nil, history, nil
	}
	if err := s.pool.SendBatch(ctx, &batch).Close(); err != nil {
		return nil, nil, err
	}
	if err := s.readBatchDocs(ctx, docs, in.revisions); err != nil {
		return nil, nil, err
	}
	out := make(map[string][]SummaryTopic, len(active))
	for _, id := range active {
		out[id] = workspaceStandings(users, topics[id], in.quizzes[id], in.events[id], docs.items, nil, now, nil)[userID]
	}
	return out, history, nil
}

// Use the same session dates and workspace attribution as StudyHistory.
// A single query covers all visible study workspaces, without fetching scores,
// answers or images. Allow an extra day for time zone and DST boundaries.
func queueLearningWeek(batch *pgx.Batch, userID string, now time.Time, workspaces []LearningWorkspace) {
	if len(workspaces) == 0 {
		return
	}
	byID := make(map[string]*LearningWorkspace, len(workspaces))
	for i := range workspaces {
		byID[workspaces[i].WorkspaceID] = &workspaces[i]
	}
	batch.Queue(`SELECT rs.workspace_id, 'revision' AS kind, rs.last_answer_at AS at
   FROM review_sessions rs WHERE rs.user_id=$1 AND rs.last_answer_at BETWEEN $2 AND $3
   UNION ALL
   SELECT COALESCE(m.workspace_id, m.practice_workspace_id), a.kind, a.taken_at
   FROM attempts a JOIN materials m ON m.id=a.material_id
   WHERE a.user_id=$1 AND a.kind IN ('quiz','flashcards') AND a.taken_at BETWEEN $2 AND $3
     AND COALESCE(m.workspace_id, m.practice_workspace_id) IS NOT NULL
   ORDER BY at DESC`, userID, now.Add(-8*24*time.Hour), now).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var id string
			var session LearningSession
			if err := rows.Scan(&id, &session.Kind, &session.At); err != nil {
				return err
			}
			if w := byID[id]; w != nil {
				w.RecentSessions = append(w.RecentSessions, session)
			}
		}
		return rows.Err()
	})
}

func learningWorkspaceRow(ws *learningWorkspace, topics []SummaryTopic, tried, items int) LearningWorkspace {
	row := LearningWorkspace{WorkspaceID: ws.id, Name: ws.name, IconID: ws.iconID, IconAsset: ws.iconAsset, Labels: []LearningLabelCount{},
		Tried: tried, Items: items, LastPractisedAt: ws.lastPractised, CoverColor: ws.coverColor, IsClass: ws.isClass}
	// Weakest first, so a row reads what needs attention before what is fine.
	for _, label := range []string{review.LabelNeedsPractice, review.LabelAttempted, review.LabelFamiliar, review.LabelProficient, review.LabelMastered, review.LabelNotStarted} {
		n := 0
		for _, t := range topics {
			if t.Label == label {
				n++
			}
		}
		if n > 0 {
			row.Labels = append(row.Labels, LearningLabelCount{Label: label, Count: n})
		}
	}
	return row
}

// learningActivity pairs the weekly shelf with each recently used workspace's first quiz or set the user
// has never practised, in reading order, the workspace opened last first.
func (s *Store) learningActivity(ctx context.Context, userID string, scope []*learningWorkspace, byID map[string]*learningWorkspace, now time.Time, workspaces []LearningWorkspace) ([]LearningRow, error) {
	var batch pgx.Batch
	queueLearningWeek(&batch, userID, now, workspaces)
	since := now.Add(-learningStartWindow)
	recent := func(t *time.Time) bool { return t != nil && t.After(since) }
	var ws []*learningWorkspace
	for _, w := range scope {
		if w.joined && (recent(w.lastVisit) || recent(w.lastPractised)) {
			ws = append(ws, w)
		}
	}
	latest := func(w *learningWorkspace) time.Time {
		var t time.Time
		for _, c := range []*time.Time{w.lastVisit, w.lastPractised} {
			if c != nil && c.After(t) {
				t = *c
			}
		}
		return t
	}
	sort.SliceStable(ws, func(i, j int) bool { return latest(ws[i]).After(latest(ws[j])) })
	ids := make([]string, 0, len(ws))
	for _, w := range ws {
		ids = append(ids, w.id)
	}
	first := map[string]LearningRow{}
	if len(ids) > 0 {
		batch.Queue(`SELECT m.id, m.workspace_id, m.title, m.kind FROM materials m
		LEFT JOIN topics t ON t.id=m.topic_id
		LEFT JOIN study_progress sp ON sp.material_id=m.id AND sp.user_id=$1
		WHERE m.workspace_id = ANY($2) AND m.kind IN ('quiz','flashcards') AND m.trashed_at IS NULL
			AND m.parent_material_id IS NULL AND m.assignment_id IS NULL AND sp.material_id IS NULL
			AND workspace_item_visible(`+materialHiddenSQL+`, m.workspace_id, $1)
		ORDER BY m.topic_id IS NULL, t.position, m.position, m.created_at DESC, m.id`, userID, ids).Query(func(rows pgx.Rows) error {
			for rows.Next() {
				var id, wsID, title, kind string
				if err := rows.Scan(&id, &wsID, &title, &kind); err != nil {
					return err
				}
				if _, ok := first[wsID]; ok {
					continue
				}
				w := byID[wsID]
				// A size of 0 is empty or refused: nothing to start.
				size := w.sizes[id]
				if size == 0 {
					continue
				}
				first[wsID] = LearningRow{Kind: LearningStart, WorkspaceID: wsID, WorkspaceName: w.name, MaterialID: &id,
					MaterialKind: kind, Title: title, Total: size}
			}
			return rows.Err()
		})
	}
	if batch.Len() > 0 {
		if err := s.pool.SendBatch(ctx, &batch).Close(); err != nil {
			return nil, err
		}
	}
	out := []LearningRow{}
	for _, w := range ws {
		if r, ok := first[w.id]; ok {
			out = append(out, r)
		}
	}
	return out, nil
}

// learningSuggestions fills What to do next with the highest scored
// suggestions, at most suggestionsPerWS per workspace, past any topic already
// being continued.
func (s *Store) learningSuggestions(ctx context.Context, out *LearningOverview, list []ReviewSuggestion, continuing []HistoryRow) error {
	sort.SliceStable(list, func(i, j int) bool { return list[i].score > list[j].score })
	if err := s.nameTopics(ctx, list); err != nil {
		return err
	}
	perWS := map[string]int{}
	for i := range list {
		if len(out.Next) >= learningRows {
			break
		}
		sg := &list[i]
		if perWS[sg.WorkspaceID] == suggestionsPerWS || continues(continuing, sg) {
			continue
		}
		perWS[sg.WorkspaceID]++
		out.Next = append(out.Next, LearningRow{Kind: LearningReview, WorkspaceID: sg.WorkspaceID, WorkspaceName: sg.WorkspaceName, Suggestion: sg})
	}
	return nil
}

// continues is whether Continue already holds a revision of the suggestion's
// group.
func continues(rows []HistoryRow, sg *ReviewSuggestion) bool {
	return slices.ContainsFunc(rows, func(r HistoryRow) bool {
		return r.Kind == HistoryRevision && r.WorkspaceID != nil && *r.WorkspaceID == sg.WorkspaceID &&
			r.Group != nil && *r.Group == sg.Group && (sg.TopicName == "" || slices.Contains(r.Topics, sg.TopicName))
	})
}

/* --------------------------------------------------------------- topics */

// SummaryTopic is one topic's standing, for Summary and Workspaces.
type SummaryTopic struct {
	Group   string  `json:"group" enum:"topic,others"`
	TopicID *string `json:"topicId,omitempty"`
	Name    string  `json:"name,omitempty"`
	Label   string  `json:"label" enum:"not_started,attempted,needs_practice,familiar,proficient,mastered"`
	// Right, Partial and Wrong count each question's latest answer; Asked is
	// their sum.
	Right    int `json:"right"`
	Partial  int `json:"partial"`
	Wrong    int `json:"wrong"`
	Asked    int `json:"asked"`
	Attempts int `json:"attempts,omitempty"`
	// Unattempted counts the topic's questions with no answer yet, those of a
	// quiz left partway included.
	Unattempted int        `json:"unattempted"`
	LastAt      *time.Time `json:"lastAt,omitempty"`
}

// StudyTopics is Study → Summary: the caller's own standing per topic.
type StudyTopics struct {
	Topics []SummaryTopic `json:"topics" nullable:"false"`
}

// WorkspaceStudyTopics reads Summary, refused to a class's owner and editors
// (canEdit), who have no results of their own.
func (s *Store) WorkspaceStudyTopics(ctx context.Context, userID, wsID string, canEdit bool, now time.Time) (StudyTopics, error) {
	out := StudyTopics{Topics: []SummaryTopic{}}
	var kind WorkspaceKind
	if err := s.pool.QueryRow(ctx, `SELECT kind FROM workspaces WHERE id=$1`, wsID).Scan(&kind); err != nil {
		return out, err
	}
	if canEdit && kind == WorkspaceClass {
		return out, ErrForbidden
	}
	var err error
	out.Topics, err = s.topicStandings(ctx, userID, wsID, now)
	return out, err
}

// gradesHeldSQL is true for an answer event ae whose assignment's grades staff
// have not released yet (Show grades Manual): it waits for the release, in
// labels and in a member's Still missing alike.
const gradesHeldSQL = `EXISTS (SELECT 1 FROM attempts t JOIN assignments a ON a.id=t.assignment_id
	WHERE t.id=ae.attempt_id AND a.grades_shown='manual' AND a.grades_released_at IS NULL)`

// topicStandings is every topic holding a quiz the caller can see, a question
// of one, or an answer, in reading order with Other files last, each with its
// label. An answer counts toward each of its question's topics (itemTopics);
// flashcards stay out of mastery. A trashed quiz's answers still count, a
// deleted quiz's toward the topics they were given in. It is membersStandings read for one
// member.
func (s *Store) topicStandings(ctx context.Context, userID, wsID string, now time.Time) ([]SummaryTopic, error) {
	topics, err := s.topicsOf(ctx, wsID)
	if err != nil {
		return nil, err
	}
	standings, err := s.membersStandings(ctx, wsID, []string{userID}, topics, now)
	if err != nil {
		return nil, err
	}
	if standings[userID] == nil {
		return []SummaryTopic{}, nil
	}
	return standings[userID], nil
}
