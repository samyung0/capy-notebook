package store

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// Explore (Epo 2026-12-03, the Gallery mock) is one list of what accounts
// share with every signed-in account: public workspaces, public question
// banks, and quizzes and flashcard sets public on their own or inside a public
// workspace (not trashed, hidden, embedded or an assignment's). Everything
// comes from a live owner: not deleted, pending deletion or suspended. There
// are no clone counts ("i dont want to promote cloning"): the list sorts by
// date or name, and while searching by how well an item matches, with typos
// tolerated as the account search does (searchMatch). Quizzes and flashcard
// sets come from their stored preview, never their content.

// ExplorePageSize is how many items one Explore page holds at most.
const ExplorePageSize = 50

// ExploreKind is what an Explore item is.
type ExploreKind string

const (
	ExploreWorkspace  ExploreKind = "workspace"
	ExploreBank       ExploreKind = "bank"
	ExploreQuiz       ExploreKind = "quiz"
	ExploreFlashcards ExploreKind = "flashcards"
)

func (ExploreKind) Schema(r huma.Registry) *huma.Schema {
	return enumRef(r, "ExploreItemKind", "workspace", "bank", "quiz", "flashcards")
}

// ExploreFilter picks an Explore page. Kind is "all" or an ExploreKind; Sort
// is newest, updated, name or match (match needs a Query). Author keeps one
// account's items. Limit is at most ExplorePageSize.
type ExploreFilter struct {
	Kind   string
	Query  string
	Sort   string
	Author string
	Limit  int
	Cursor string
}

// ExploreAuthor is who shares an item: a workspace's or bank's owner, the
// owner of a quiz's or set's workspace, or of the standalone quiz or set.
type ExploreAuthor struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	AvatarURL string `json:"avatarUrl,omitempty"`
}

// ExploreItem is one item of any kind; the fields after Author are filled for
// the kinds their comments name.
type ExploreItem struct {
	ID          string        `json:"id"`
	Kind        ExploreKind   `json:"kind"`
	Name        string        `json:"name" doc:"A workspace's or bank's name, a quiz's or flashcard set's title; empty for a default bank (isDefault), which the app names after its author"`
	CreatedAt   time.Time     `json:"createdAt"`
	UpdatedAt   time.Time     `json:"updatedAt" doc:"When it or what it holds last changed: a workspace's newest file added or material changed, a bank's newest question change"`
	Author      ExploreAuthor `json:"author"`
	Cover       *cover.Cover  `json:"cover,omitempty" doc:"The card's cover art, any kind; absent means none, the kind's default look"`
	Description string        `json:"description,omitempty"`
	Tags        []string      `json:"tags,omitempty" nullable:"false"`
	// Workspace.
	IconID    string `json:"iconId,omitempty" doc:"Workspaces"`
	FileCount *int   `json:"fileCount,omitempty" doc:"Workspaces: the files a visitor sees"`
	// Bank.
	IsDefault bool           `json:"isDefault,omitempty" doc:"Banks: its author's default bank, with no name of its own"`
	Question  map[string]any `json:"question,omitempty" doc:"Banks: the newest question, answer-free (as readers see a quiz), for the card; absent for an empty bank"`
	// Bank and quiz.
	QuestionCount *int `json:"questionCount,omitempty" doc:"Banks and quizzes (a quiz's from its stored preview)"`
	// Quiz and flashcards.
	WorkspaceID string          `json:"workspaceId,omitempty" doc:"Quizzes and flashcard sets in a public workspace"`
	CardCount   *int            `json:"cardCount,omitempty" doc:"Flashcard sets, from the stored preview"`
	Preview     MaterialPreview `json:"preview,omitempty" doc:"Quizzes and flashcard sets: the stored card preview Files draws"`
}

// ExploreCounts is how many items of each kind a search finds.
type ExploreCounts struct {
	All        int `json:"all"`
	Workspace  int `json:"workspace"`
	Bank       int `json:"bank"`
	Quiz       int `json:"quiz"`
	Flashcards int `json:"flashcards"`
}

type ExplorePage struct {
	Items      []ExploreItem `json:"items" nullable:"false"`
	NextCursor string        `json:"nextCursor,omitempty"`
	// Counts come with a search, for the kind tabs.
	Counts *ExploreCounts `json:"counts,omitempty" doc:"With q only: the hits of every kind, whatever kind asks for"`
}

// exploreSorts are the keyset sorts over the listed rows (alias x); match
// pages by offset instead (searchOffset).
var exploreSorts = map[string]struct {
	sort      listSort
	ascending bool
}{
	"newest":  {listSort{column: "x.created_at", kind: "time"}, false},
	"updated": {listSort{column: "x.updated_at", kind: "time"}, false},
	"name":    {listSort{column: "x.name_key", kind: "text"}, true},
}

// exploreOwnerLive keeps items whose owner (alias owner) is live.
const exploreOwnerLive = `owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL AND owner.suspended_at IS NULL`

// exploreArms is each kind's listed rows: kind, id, name_key (the sort name),
// created_at, updated_at, author_id, and for a search phrase (it holds the
// query as typed) and match_name (the name its typos are counted on). author
// is the Author filter's parameter, "" for none. A workspace's updated_at is
// worked out (exploreWorkspaceUpdated) only when the list sorts by it
// (byUpdate); otherwise it is its creation time and the page works out its own
// rows' times.
func exploreArms(author, like string, byUpdate bool) map[ExploreKind]string {
	authorOf := func(col string) string {
		if author == "" {
			return ""
		}
		return ` AND ` + col + `=` + author
	}
	phrase := func(cond string) string {
		if like == "" {
			return `false AS phrase, ''::text AS match_name`
		}
		return cond
	}
	workspaceUpdated := `w.created_at`
	if byUpdate {
		workspaceUpdated = exploreWorkspaceUpdated
	}
	// A default bank has no name and sorts and matches as the app names it for
	// everyone but its owner (bankName).
	bankName := `CASE WHEN b.is_default THEN COALESCE(owner.name,'') || '’s bank' ELSE b.name END`
	// A quiz or set is public on its own or by its workspace: two parts, so
	// each reads by its own privacy index (materials_privacy_idx,
	// workspaces_privacy_idx) rather than every material of the kind.
	material := func(kind ExploreKind) string {
		cols := `SELECT m.kind, m.id, lower(m.title) AS name_key, m.created_at, m.updated_at, owner.id AS author_id,
				` + phrase(`(lower(m.title) LIKE `+like+` OR EXISTS (SELECT 1 FROM entity_tags et JOIN tags t ON t.id=et.tag_id
                   WHERE et.material_id=m.id AND lower(t.name) LIKE `+like+`)) AS phrase, m.title AS match_name`)
		kept := ` AND m.kind='` + string(kind) + `' AND m.trashed_at IS NULL AND m.parent_material_id IS NULL
				AND m.assignment_id IS NULL AND NOT m.hidden AND ` + exploreOwnerLive + authorOf("owner.id")
		return cols + `
			FROM materials m JOIN users owner ON owner.id=m.owner_user_id
			WHERE m.privacy='public' AND m.workspace_id IS NULL` + kept + `
			UNION ALL
			` + cols + `
			FROM workspaces w JOIN materials m ON m.workspace_id=w.id JOIN users owner ON owner.id=w.user_id
			WHERE w.privacy='public'` + kept
	}
	return map[ExploreKind]string{
		ExploreWorkspace: `SELECT 'workspace' AS kind, w.id, lower(w.name) AS name_key, w.created_at,
				` + workspaceUpdated + ` AS updated_at, w.user_id AS author_id,
				` + phrase(`(lower(w.name) LIKE `+like+` OR EXISTS (SELECT 1 FROM entity_tags et JOIN tags t ON t.id=et.tag_id
					WHERE et.workspace_id=w.id AND lower(t.name) LIKE `+like+`)) AS phrase, w.name AS match_name`) + `
			FROM workspaces w JOIN users owner ON owner.id=w.user_id
			WHERE w.privacy='public' AND ` + exploreOwnerLive + authorOf("w.user_id"),
		ExploreBank: `SELECT 'bank' AS kind, b.id, lower(` + bankName + `) AS name_key, b.created_at, b.updated_at,
				b.user_id AS author_id,
				` + phrase(`lower(`+bankName+`) LIKE `+like+` AS phrase, `+bankName+` AS match_name`) + `
			FROM item_banks b JOIN users owner ON owner.id=b.user_id
			WHERE b.privacy='public' AND ` + exploreOwnerLive + authorOf("b.user_id"),
		ExploreQuiz:       material(ExploreQuiz),
		ExploreFlashcards: material(ExploreFlashcards),
	}
}

// exploreWorkspaceUpdated is when workspace w last changed for a visitor: a
// file they see added or such a material changed (not materialHiddenSQL,
// aliased wm here). It holds no time of its own
// past its creation. Two lookups per workspace, so the list works it out for
// every public workspace only to sort by it.
const exploreWorkspaceUpdated = `GREATEST(w.created_at,
	(SELECT max(wm.updated_at) FROM materials wm WHERE wm.workspace_id=w.id AND wm.trashed_at IS NULL
		AND wm.parent_material_id IS NULL AND NOT (wm.hidden OR wm.assignment_id IS NOT NULL)),
	(SELECT max(wf.added_at) FROM files wf WHERE wf.workspace_id=w.id AND wf.trashed_at IS NULL
		AND NOT wf.hidden AND wf.submission_position IS NULL))`

var exploreKinds = []ExploreKind{ExploreWorkspace, ExploreBank, ExploreQuiz, ExploreFlashcards}

// exploreCountsSQL counts a search's hits by kind, as ExploreCounts.
const exploreCountsSQL = `(SELECT json_build_object('all', count(*),
	'workspace', count(*) FILTER (WHERE kind='workspace'), 'bank', count(*) FILTER (WHERE kind='bank'),
	'quiz', count(*) FILTER (WHERE kind='quiz'), 'flashcards', count(*) FILTER (WHERE kind='flashcards'))
	FROM hits)`

// Explore reads one page. Without a query it lists the kind's rows by the
// sort, a page at a time by keyset. A query keeps the items whose name holds
// it or whose every word is within the edits its length allows
// (search_typos, as searchMatch; also by tag for workspaces and materials), and
// of those a hit with typos only while fewer than searchFewHits hits of its
// kind are closer (as Search's fewestTypos). match ranks them as a bank
// search does: holding the query as typed first, then fewer typos, then
// newest, paged by offset. A search also counts every kind's hits.
//
// One statement reads the page and the counts: the hits (with their typos,
// worked out once) are a CTE both read, and the page comes back as one JSON
// array, so a page with no rows still brings the counts.
func (s *Store) Explore(ctx context.Context, f ExploreFilter) (ExplorePage, error) {
	limit := f.Limit
	if limit <= 0 || limit > ExplorePageSize {
		limit = ExplorePageSize
	}
	kinds := exploreKinds
	if f.Kind != "all" {
		kinds = []ExploreKind{ExploreKind(f.Kind)}
		if !slices.Contains(exploreKinds, kinds[0]) {
			return ExplorePage{}, fmt.Errorf("unknown explore kind %q", f.Kind)
		}
	}
	query := strings.TrimSpace(f.Query)
	var args []any
	arg := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	author, like, lowered := "", "", ""
	if f.Author != "" {
		author = arg(f.Author)
	}
	if query != "" {
		like, lowered = arg(containsPattern(query)), arg(strings.ToLower(query))
		// Every kind is searched, for the counts; the page keeps the asked.
		kinds = exploreKinds
	}
	arms := exploreArms(author, like, f.Sort == "updated")
	parts := make([]string, 0, len(kinds))
	for _, kind := range kinds {
		parts = append(parts, arms[kind])
	}
	hits := strings.Join(parts, "\nUNION ALL\n")
	counts := `NULL::json`
	if query != "" {
		hits = `SELECT * FROM (SELECT *, count(*) OVER (PARTITION BY kind ORDER BY typos
				RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS closer
			FROM (SELECT l.*, CASE WHEN l.phrase THEN 0 ELSE search_typos(l.match_name, ` + lowered + `) END AS typos
				FROM (` + hits + `) l) t
			WHERE typos IS NOT NULL) r WHERE closer < ` + arg(searchFewHits)
		counts = exploreCountsSQL
	}
	where := ` WHERE true`
	if f.Kind != "all" {
		where += ` AND x.kind=` + arg(f.Kind)
	}
	var order string
	offset := 0
	sort, keyset := exploreSorts[f.Sort]
	switch {
	case keyset:
		clause, cursorArgs, err := cursorClause(sort.sort, "x.id", sort.ascending, f.Cursor, len(args)+1)
		if err != nil {
			return ExplorePage{}, err
		}
		args = append(args, cursorArgs...)
		where += clause
		order = orderClause(sort.sort, "x.id", sort.ascending)
	case f.Sort == "match" && query != "":
		var err error
		if offset, err = searchOffset(f.Cursor); err != nil {
			return ExplorePage{}, err
		}
		order = ` ORDER BY x.phrase DESC, x.typos, x.created_at DESC, x.id DESC`
	default:
		return ExplorePage{}, fmt.Errorf("unknown explore sort %q", f.Sort)
	}
	updated := `x.updated_at`
	if f.Sort != "updated" {
		updated = `CASE WHEN x.kind='workspace' THEN ` + exploreWorkspaceUpdated + ` ELSE x.updated_at END`
	}
	stmt := `WITH hits AS (` + hits + `)
		SELECT ` + counts + `, (SELECT json_agg(json_build_object('nameKey', x.name_key,
				'kind', x.kind, 'id', x.id, 'name', COALESCE(w.name, b.name, m.title),
				'createdAt', x.created_at, 'updatedAt', ` + updated + `,
				'author', json_build_object('id', owner.id, 'name', ` + authorNameSQL + `, 'avatarUrl', ` + authorAvatarSQL + `),
				'cover', COALESCE(w.cover, b.cover, m.cover), 'iconId', COALESCE(w.icon_id,''),
				'fileCount', CASE WHEN w.id IS NOT NULL THEN (SELECT count(*) FROM files f WHERE f.workspace_id=w.id
					AND f.trashed_at IS NULL AND NOT f.hidden AND f.submission_position IS NULL) END,
				'isDefault', COALESCE(b.is_default, false), 'description', COALESCE(m.description, w.description, b.description, ''),
                'tags', CASE WHEN m.id IS NOT NULL THEN ` + materialTagNames + `
                    WHEN w.id IS NOT NULL THEN ARRAY(SELECT t.name FROM entity_tags et JOIN tags t ON t.id=et.tag_id WHERE et.workspace_id=w.id ORDER BY t.name) END,
				'question', (SELECT q.question FROM item_bank_questions q WHERE q.bank_id=b.id ORDER BY q.created_at DESC, q.id DESC LIMIT 1),
				'questionCount', CASE WHEN b.id IS NOT NULL THEN (SELECT count(*) FROM item_bank_questions q WHERE q.bank_id=b.id)
					WHEN m.kind='quiz' THEN (m.preview->>'questionCount')::int END,
				'workspaceId', COALESCE(m.workspace_id,''),
				'cardCount', CASE WHEN m.kind='flashcards' THEN (m.preview->>'cardCount')::int END,
				'preview', m.preview)` + order + `)
			FROM (SELECT x.* FROM hits x` + where + order + ` LIMIT ` + arg(limit+1) + ` OFFSET ` + arg(offset) + `) x
			JOIN users owner ON owner.id=x.author_id
			LEFT JOIN workspaces w ON x.kind='workspace' AND w.id=x.id
			LEFT JOIN item_banks b ON x.kind='bank' AND b.id=x.id
			LEFT JOIN materials m ON x.kind IN ('quiz','flashcards') AND m.id=x.id)`
	var countsJSON, itemsJSON []byte
	if err := s.pool.QueryRow(ctx, stmt, args...).Scan(&countsJSON, &itemsJSON); err != nil {
		return ExplorePage{}, err
	}
	page := ExplorePage{Items: []ExploreItem{}}
	if countsJSON != nil {
		page.Counts = &ExploreCounts{}
		if err := json.Unmarshal(countsJSON, page.Counts); err != nil {
			return ExplorePage{}, err
		}
	}
	var got []struct {
		ExploreItem
		NameKey string `json:"nameKey"`
	}
	if itemsJSON != nil {
		if err := json.Unmarshal(itemsJSON, &got); err != nil {
			return ExplorePage{}, err
		}
	}
	for _, row := range got[:min(len(got), limit)] {
		item := row.ExploreItem
		if string(item.Preview) == "null" {
			item.Preview = nil
		}
		if item.Question != nil {
			// Bank rows are not checked again on read: a question this build
			// cannot compute is logged and left off its card, which shows no
			// sample question as an empty bank's does, and the rest of the
			// page shows (Epo 2026-12-21, "Leave that question out").
			views, err := questions.LearnerViewsSeeded([]map[string]any{item.Question}, item.ID)
			if err != nil {
				obs.Log(ctx).Warn("explore bank question left out", "bank_id", item.ID, "error", err)
				item.Question = nil
			} else {
				item.Question = views[0]
			}
		}
		page.Items = append(page.Items, item)
	}
	if len(got) > limit {
		last := got[limit-1]
		if keyset {
			at := last.CreatedAt
			if f.Sort == "updated" {
				at = last.UpdatedAt
			}
			page.NextCursor = encodeListCursor(cursorPrimary(sort.sort, at, last.NameKey, 0), last.ID)
		} else {
			page.NextCursor = encodeListCursor(strconv.Itoa(offset+limit), searchCursor)
		}
	}
	return page, nil
}
