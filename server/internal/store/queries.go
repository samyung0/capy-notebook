package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/samyung0/capy-notebook/server/internal/cover"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/copytext"
	"github.com/samyung0/capy-notebook/server/internal/embeddingpins"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

/* ------------------------------------------------------------------ patches */

type WorkspacePatch struct {
	IconAsset   *string
	AutoProcess *bool     `json:"autoProcess"`
	Description *string   `json:"description"`
	Name        *string   `json:"name"`
	IconID      *string   `json:"iconId"`
	Tags        *[]TagRef `json:"tags"`
	// Cover replaces the card's cover; ClearCover removes it.
	Cover      *cover.Cover `json:"cover"`
	ClearCover bool         `json:"clearCover"`
}

type WorkspaceCreate struct {
	IconAsset   string
	Name        string
	Tags        []TagRef
	Description *string
	IconID      *string
	Cover       *cover.Cover
	// Kind defaults to personal; a clone takes its own (cloneKind).
	Kind WorkspaceKind
}
type TopicPatch struct {
	Name        *string `json:"name"`
	Description *string `json:"description"`
	Order       *int    `json:"order"`
}
type QuizMetadataPatch struct {
	Name       *string      `json:"name"`
	Topics     *[]string    `json:"topics"`
	Cover      *cover.Cover `json:"-"`
	ClearCover bool         `json:"-"`
	UpdatedBy  string       `json:"-"`
}
type TaskPatch struct {
	Title *string `json:"title"`
	Meta  *string `json:"meta"`
	Done  *bool   `json:"done"`
}
type EventPatch struct {
	Title    *string    `json:"title"`
	Start    *time.Time `json:"start"`
	End      *time.Time `json:"end"`
	LabelIDs *[]string  `json:"labelIds"`
	Location *string    `json:"location"`
	Note     *string    `json:"note"`
}
type LabelPatch struct {
	Name  *string    `json:"name"`
	Color *UserColor `json:"color"`
}

/* --------------------------------------------------------------- me / shell */

// searchSectionLimit bounds each section a global search reads.
const searchSectionLimit = 50

// likeEscaper keeps LIKE's wildcards in a search literal.
var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// containsPattern is a LIKE pattern matching q anywhere, case-folded, with
// q's own % and _ matched literally.
func containsPattern(q string) string {
	return "%" + likeEscaper.Replace(strings.ToLower(q)) + "%"
}

func (s *Store) Search(ctx context.Context, userID, q string) ([]SearchResult, error) {
	out := []SearchResult{}
	like := containsPattern(q)

	rows, err := s.pool.Query(ctx, `SELECT w.id, w.name, w.icon_id, COALESCE(w.icon_asset_id, ''), `+searchTypos("w.name")+`,
			COALESCE((SELECT array_agg(t.name) FROM entity_tags et JOIN tags t ON t.id=et.tag_id
				WHERE et.workspace_id=w.id), '{}')
		FROM workspaces w
		JOIN users owner ON owner.id=w.user_id
		WHERE w.id IN (`+visibleWorkspacesSQL("$2")+`)
			AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL AND owner.suspended_at IS NULL
			AND (`+searchMatch("w.name")+`
			OR EXISTS (SELECT 1 FROM entity_tags et JOIN tags t ON t.id=et.tag_id
				WHERE et.workspace_id=w.id AND lower(t.name) LIKE $1))
		ORDER BY `+searchRank("w.name")+`
		LIMIT `+strconv.Itoa(searchSectionLimit), like, userID, strings.ToLower(q))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var typos int
		var id, name, iconID, iconAsset string
		var tags []string
		if err := rows.Scan(&id, &name, &iconID, &iconAsset, &typos, &tags); err != nil {
			return nil, err
		}
		out = append(out, SearchResult{Typos: typos, ID: id, Kind: "workspace", IconID: iconID, IconAsset: iconAsset, Title: name, Subtitle: strings.Join(tags, " · "), Href: "/workspaces/" + id})
	}
	rows.Close()

	// Files in what the caller can open: the workspaces above (Sam
	// 2026-10-19) and its own standalone files. Never rows it only pays for.
	rows, err = s.pool.Query(ctx, `SELECT f.id, f.name, `+searchTypos("f.name")+`, COALESCE(f.workspace_id, ''), COALESCE(w.name, ''), f.kind FROM files f
		LEFT JOIN workspaces w ON w.id=f.workspace_id
		JOIN users owner ON owner.id=COALESCE(w.user_id, f.user_id)
		WHERE (f.workspace_id IN (`+visibleWorkspacesSQL("$2")+`) OR (f.workspace_id IS NULL AND f.user_id=$2))
			AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL AND owner.suspended_at IS NULL
			AND f.trashed_at IS NULL AND f.submission_position IS NULL AND f.bank_question_id IS NULL AND `+searchMatch("f.name")+`
			AND workspace_item_visible(f.hidden, f.workspace_id, $2)
		ORDER BY `+searchRank("f.name")+`
		LIMIT `+strconv.Itoa(searchSectionLimit), like, userID, strings.ToLower(q))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var typos int
		var id, name, wsID, wsName string
		var fileKind FileKind
		if err := rows.Scan(&id, &name, &typos, &wsID, &wsName, &fileKind); err != nil {
			return nil, err
		}
		href := "/workspaces/" + wsID + "?file=" + id
		if wsID == "" {
			href = "/files/" + id
		}
		out = append(out, SearchResult{Typos: typos, ID: id, Kind: "file", FileKind: fileKind, Title: name, Subtitle: wsName, Href: href})
	}
	rows.Close()

	rows, err = s.pool.Query(ctx, `SELECT id, title, `+searchTypos("title")+`, COALESCE(location,'') FROM events WHERE user_id=$2 AND `+searchMatch("title")+`
		ORDER BY `+searchRank("title")+`
		LIMIT `+strconv.Itoa(searchSectionLimit), like, userID, strings.ToLower(q))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var typos int
		var id, title, loc string
		if err := rows.Scan(&id, &title, &typos, &loc); err != nil {
			return nil, err
		}
		out = append(out, SearchResult{Typos: typos, ID: id, Kind: "event", Title: title, Subtitle: loc, Href: "/schedule"})
	}
	rows.Close()

	// Every material the caller can open by its title (Epo 2026-11-13), as
	// the flashcard sets were: not an embedded one, which lives in its note.
	// A canvas sits in no workspace and is held by its own rule, so it is
	// read apart below.
	rows, err = s.pool.Query(ctx, `SELECT m.id, m.kind, m.title, `+searchTypos("m.title")+`, m.workspace_name
		FROM materials m
		LEFT JOIN workspaces w ON w.id=m.workspace_id
		JOIN users owner ON owner.id=COALESCE(w.user_id, m.owner_user_id)
		WHERE m.trashed_at IS NULL AND (owner.id=$2 OR m.workspace_id IN (`+visibleWorkspacesSQL("$2")+`))
			AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL AND owner.suspended_at IS NULL
			AND m.kind <> 'canvas' AND m.parent_material_id IS NULL AND m.assignment_id IS NULL AND `+searchMatch("m.title")+`
			AND workspace_item_visible(m.hidden, m.workspace_id, $2)
		ORDER BY `+searchRank("m.title")+`
		LIMIT `+strconv.Itoa(searchSectionLimit), like, userID, strings.ToLower(q))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var typos int
		var id, kind, name, wsName string
		if err := rows.Scan(&id, &kind, &name, &typos, &wsName); err != nil {
			return nil, err
		}
		href := "/materials/" + id
		if kind == string(MaterialFlashcards) {
			href = "/flashcards/" + id
		}
		out = append(out, SearchResult{Typos: typos, ID: id, Kind: SearchKind(kind), Title: name, Subtitle: wsName, Href: href})
	}
	rows.Close()

	// Every canvas the caller holds a role on (materialAccessRow.canvasRole,
	// as lostCanvasSQL reads it): their own, and the other members' shared
	// ones in their workspaces (Epo 2026-11-18). Both arms of the first clause
	// read an index: `= ANY(ARRAY(...))` gives the planner the workspace ids
	// as one array, where `IN (subquery)` under an OR scanned every canvas.
	// One of a workspace opens on its Canvas panel, one of their own on the
	// Canvas page, each at that canvas.
	rows, err = s.pool.Query(ctx, `SELECT m.id, m.title, `+searchTypos("m.title")+`, COALESCE(m.canvas_workspace_id, ''), COALESCE(w.name, '')
		FROM materials m
		LEFT JOIN workspaces w ON w.id=m.canvas_workspace_id
		WHERE (m.owner_user_id=$2 OR m.canvas_workspace_id = ANY(ARRAY(`+memberWorkspacesSQL("$2")+`)))
			AND NOT `+lostCanvasSQL("m", "$2")+`
			AND m.kind='canvas' AND m.trashed_at IS NULL AND `+searchMatch("m.title")+`
		ORDER BY `+searchRank("m.title")+`
		LIMIT `+strconv.Itoa(searchSectionLimit), like, userID, strings.ToLower(q))
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var typos int
		var id, name, wsID, wsName string
		if err := rows.Scan(&id, &name, &typos, &wsID, &wsName); err != nil {
			return nil, err
		}
		href := "/canvas?c=" + id
		if wsID != "" {
			href = "/workspaces/" + wsID + "?view=canvas&c=" + id
		}
		out = append(out, SearchResult{Typos: typos, ID: id, Kind: SearchKind(MaterialCanvas), Title: name, Subtitle: wsName, Href: href})
	}
	rows.Close()

	return firstOfEachKind(fewestTypos(out, searchFewHits), searchKindLimit), nil
}

// searchKindLimit is how many hits of each kind a search shows.
const searchKindLimit = 5

// searchMatch is whether a name matches the search: it holds the query ($1),
// or every query word is within the edits its length allows of the name's
// words (search_typos, migration 0172). $3 is the lowered query.
func searchMatch(col string) string {
	return `(lower(` + col + `) LIKE $1 OR search_typos(` + col + `, $3) IS NOT NULL)`
}

// searchTypos is a hit's typo count, 0 for one holding the query.
func searchTypos(col string) string {
	return `COALESCE(search_typos(` + col + `, $3), 0)`
}

// searchRank orders a section's hits: the whole name first, then names
// starting with the query, then ones holding it, then fewer typos, then
// shorter names.
func searchRank(col string) string {
	return `lower(` + col + `) = $3 DESC, starts_with(lower(` + col + `), $3) DESC, lower(` + col + `) LIKE $1 DESC, ` +
		searchTypos(col) + `, length(` + col + `), ` + col
}

// searchFewHits is when a kind looks further: hits a typo away show only while
// it has fewer closer ones than this, and two typos away likewise (Typesense's
// typo_tokens_threshold), so a close match is not buried under loose ones.
const searchFewHits = 3

// fewestTypos keeps, per kind, each hit whose kind has fewer than few hits
// with fewer typos than it.
func fewestTypos(results []SearchResult, few int) []SearchResult {
	closer := map[SearchKind]map[int]int{}
	for _, r := range results {
		if closer[r.Kind] == nil {
			closer[r.Kind] = map[int]int{}
		}
		closer[r.Kind][r.Typos]++
	}
	out := make([]SearchResult, 0, len(results))
	for _, r := range results {
		under := 0
		for typos, n := range closer[r.Kind] {
			if typos < r.Typos {
				under += n
			}
		}
		if under < few {
			out = append(out, r)
		}
	}
	return out
}

// firstOfEachKind keeps the first n hits of every kind, in order.
func firstOfEachKind(results []SearchResult, n int) []SearchResult {
	seen := map[SearchKind]int{}
	out := results[:0]
	for _, r := range results {
		if seen[r.Kind] < n {
			seen[r.Kind]++
			out = append(out, r)
		}
	}
	return out
}

/* --------------------------------------------------------------- workspaces */

// Read the same owner profile as Explore with the workspace, including on a shared read.
const wsFrom = " FROM workspaces w JOIN users owner ON owner.id=w.user_id "
const wsCols = `w.id, w.name, w.description, w.privacy, w.share_role,
	COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'value', t.name) ORDER BY t.name)
		FROM entity_tags et JOIN tags t ON t.id=et.tag_id
		WHERE et.workspace_id=w.id), '[]'::jsonb),
	w.user_id, ` + authorNameSQL + `, ` + authorAvatarSQL + `,
	CASE
			WHEN owner.plan_override IS NOT NULL THEN owner.plan_override
			WHEN NOT EXISTS (SELECT 1 FROM user_subscriptions s WHERE s.user_id=owner.id)
				THEN owner.plan_tier
			ELSE COALESCE((SELECT live.plan_tier FROM user_subscriptions live
				WHERE live.user_id=owner.id
				  AND live.status IN ('active','trialing','past_due')
				  AND (live.current_period_end IS NULL OR live.current_period_end > now() - ` + renewalTolerance + `)
				ORDER BY (live.plan_tier='pro') DESC,
				  live.current_period_end DESC NULLS FIRST LIMIT 1), 'free') END,
	(SELECT count(*) FROM topics c WHERE c.workspace_id=w.id),
	(SELECT count(*) FROM files f WHERE f.workspace_id=w.id AND f.trashed_at IS NULL),
	w.created_at, w.auto_process, w.icon_id, w.cover, w.kind, COALESCE(w.icon_asset_id,'')`

// memberRoleCol resolves the requester's ($1) persisted role next to wsCols;
// the query must LEFT JOIN workspace_members AS me on that user.
const memberRoleCol = `CASE WHEN w.user_id=$1 THEN 'owner' ELSE COALESCE(me.role,'') END`

// scanWorkspace reads wsCols; extra receives any columns appended after them.
func (s *Store) scanWorkspace(row pgx.Row, extra ...any) (Workspace, error) {
	var w Workspace
	dest := append([]any{&w.ID, &w.Name, &w.Description, &w.Privacy, &w.ShareRole, &w.Tags,
		&w.OwnerUserID, &w.Author.Name, &w.Author.AvatarURL, &w.OwnerPlanTier, &w.TopicCount,
		&w.FileCount, &w.CreatedAt, &w.AutoProcess, &w.IconID, &w.Cover, &w.Kind, &w.IconAsset}, extra...)
	err := row.Scan(dest...)
	if err != nil {
		return w, err
	}
	limits, err := s.PlanLimits(w.OwnerPlanTier)
	if err != nil {
		return w, err
	}
	w.FilesLimit = limits.FilesPerWorkspace
	w.SharePath = SharePath(s.shareLinkSecret, w.ID)
	return w, err
}

// splitCSVQuery splits a comma-separated query value into trimmed non-empty parts.
func splitCSVQuery(s string) []string {
	if s == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func (s *Store) ListWorkspaces(ctx context.Context, userID, q, sortKey, tag string) ([]Workspace, error) {
	// The id set is visibleWorkspacesSQL (owned, member and still-open visited
	// workspaces), each read through a user index; an OR across the joins
	// scanned every workspace in the database.
	sb := "SELECT " + wsCols + ", " + memberRoleCol + wsFrom + "LEFT JOIN workspace_members me ON me.workspace_id=w.id AND me.user_id=$1 LEFT JOIN workspace_visits mv ON mv.workspace_id=w.id AND mv.user_id=$1 WHERE owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL AND owner.suspended_at IS NULL AND w.id IN (" + visibleWorkspacesSQL("$1") + ")"
	args := []any{userID}
	if q != "" {
		args = append(args, containsPattern(q))
		n := len(args)
		sb += fmt.Sprintf(" AND (lower(w.name) LIKE $%d OR EXISTS (SELECT 1 FROM entity_tags et JOIN tags t ON t.id=et.tag_id WHERE et.workspace_id=w.id AND lower(t.name) LIKE $%d))", n, n)
	}
	tags := splitCSVQuery(tag)
	if len(tags) > 0 {
		args = append(args, tags)
		sb += fmt.Sprintf(" AND EXISTS (SELECT 1 FROM entity_tags et JOIN tags t ON t.id=et.tag_id WHERE et.workspace_id=w.id AND t.name = ANY($%d))", len(args))
	}
	switch sortKey {
	case "created":
		sb += " ORDER BY w.created_at DESC"
	case "topics":
		sb += " ORDER BY (SELECT count(*) FROM topics c WHERE c.workspace_id=w.id) DESC"
	case "files":
		sb += " ORDER BY (SELECT count(*) FROM files f WHERE f.workspace_id=w.id AND f.trashed_at IS NULL) DESC"
	default:
		// The caller's own last open; creating one counts as opening it (Epo
		// 2026-11-05), so a new workspace lists first.
		sb += " ORDER BY COALESCE(mv.opened_at, w.created_at) DESC, w.created_at DESC"
	}
	rows, err := s.pool.Query(ctx, sb, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Workspace{}
	for rows.Next() {
		var member WorkspaceRole
		w, err := s.scanWorkspace(rows, &member)
		if err != nil {
			return nil, err
		}
		w.MemberRole = member
		out = append(out, w)
	}
	return out, rows.Err()
}

// GetWorkspace is the settings-level read: owner and editor members.
func (s *Store) GetWorkspace(ctx context.Context, userID, id string) (Workspace, error) {
	if err := s.AssertWorkspaceMemberEditor(ctx, userID, id); err != nil {
		return Workspace{}, err
	}
	w, err := s.scanWorkspace(s.pool.QueryRow(ctx, "SELECT "+wsCols+wsFrom+"WHERE w.id=$1", id))
	if isNoRows(err) {
		return w, ErrNotFound
	}
	return w, err
}

// These reads have one workspace ($1) and viewer ($2). The caller checks
// workspace access. Share one hidden-item check across rows and both EXISTS
// probes, evaluated in the same statement as the list.
const workspaceMaterialAccess = `WITH hidden_access AS (
    SELECT workspace_item_visible(true, $1, $2) AS allowed
) `

const visibleWorkspaceMaterials = `FROM materials m
    WHERE m.workspace_id=$1 AND m.parent_material_id IS NULL
        AND m.assignment_id IS NULL AND m.trashed_at IS NULL
        AND (NOT m.hidden OR (SELECT allowed FROM hidden_access))`

// WorkspaceHolds says whether the workspace holds a quiz and a flashcard set
// userID may open, as the note's Quiz and Flashcards pickers list them
// (ListOwnedMaterials with Member): with none, those commands make a new one
// at once (Epo 2026-11-27). The caller has checked read access.
func (s *Store) WorkspaceHolds(ctx context.Context, userID, id string) (quiz, flashcards bool, err error) {
	err = s.pool.QueryRow(ctx, workspaceMaterialAccess+`SELECT
		EXISTS (SELECT 1 `+visibleWorkspaceMaterials+` AND m.kind='quiz'),
		EXISTS (SELECT 1 `+visibleWorkspaceMaterials+` AND m.kind='flashcards')`,
		id, userID).Scan(&quiz, &flashcards)
	return quiz, flashcards, err
}

func (s *Store) WorkspaceStats(ctx context.Context, userID, id string) (WorkspaceStats, error) {
	if err := s.AssertWorkspaceMemberEditor(ctx, userID, id); err != nil {
		return WorkspaceStats{}, err
	}
	var st WorkspaceStats
	// Quizzes live in `materials` since 0010 (the legacy quizzes table is gone).
	err := s.pool.QueryRow(ctx, `SELECT
		(SELECT count(*) FROM topics WHERE workspace_id=$1),
		(SELECT count(*) FROM files WHERE workspace_id=$1 AND trashed_at IS NULL),
		(SELECT count(*) FROM materials WHERE workspace_id=$1 AND kind='quiz' AND parent_material_id IS NULL AND assignment_id IS NULL AND trashed_at IS NULL),
		(SELECT count(*) FROM attempts a JOIN materials m ON m.id=a.material_id WHERE m.workspace_id=$1 AND m.trashed_at IS NULL AND a.kind='quiz'),
		COALESCE((SELECT round(avg(a.pct))::int FROM attempts a JOIN materials m ON m.id=a.material_id WHERE m.workspace_id=$1 AND m.trashed_at IS NULL AND a.kind='quiz'),0)`,
		id).Scan(&st.Topics, &st.Files, &st.Quizzes, &st.Attempts, &st.AvgScore)
	if err == nil {
		err = s.workspaceIndexCounts(ctx, id, &st)
	}
	return st, err
}

// workspaceEmbedding is the vector space a workspace is bound to for its
// lifetime, stored on the row so ingest and query never have to agree by
// coincidence.
type workspaceEmbedding struct {
	Pin models.Pin
	Dim int
}

var vectorTableForPin = embeddingpins.VectorTable

// vectorTable is looked up rather than formatted, because the result is
// interpolated into SQL: only pins the schema actually has can reach a query.
func vectorTable(pin models.Pin) (string, error) {
	return vectorTableForPin(pin)
}

// newWorkspaceEmbedding resolves the embedding model a new workspace will keep
// forever. CreateWorkspace is the only production path that mints a pin;
// CloneWorkspace copies the source's. Raw INSERTs in fixtures skip this helper
// and land on the column default, which is kept equal to the seeded row.
//
// There is no reindex job and no per-file re-embed path. Changing the registry
// default only affects workspaces created after the poll picks it up.
func (s *Store) newWorkspaceEmbedding(ctx context.Context) (workspaceEmbedding, error) {
	if s.registry == nil {
		return workspaceEmbedding{Pin: models.Pin{Ref: models.Ref{ProviderSlug: "deepinfra", ModelSlug: models.SeededHopEmbedSlug}, Version: 1}, Dim: 2560}, nil
	}
	cfg, err := s.registry.Default(ctx, models.SlotRetrieval)
	if err != nil {
		return workspaceEmbedding{}, err
	}
	dim, err := cfg.EmbeddingDim()
	if err != nil {
		return workspaceEmbedding{}, err
	}
	if _, err := vectorTable(cfg.Pin()); err != nil {
		return workspaceEmbedding{}, err
	}
	return workspaceEmbedding{Pin: cfg.Pin(), Dim: dim}, nil
}

func (s *Store) CreateWorkspace(ctx context.Context, userID string, input WorkspaceCreate) (Workspace, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Workspace{}, err
	}
	defer tx.Rollback(ctx)
	id, err := s.createWorkspaceTx(ctx, tx, userID, input)
	if err != nil {
		return Workspace{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Workspace{}, err
	}
	return s.GetWorkspace(ctx, userID, id)
}

// createWorkspaceTx inserts one workspace of userID and returns its id.
func (s *Store) createWorkspaceTx(ctx context.Context, tx pgx.Tx, userID string, input WorkspaceCreate) (string, error) {
	if input.IconID != nil && !ValidIconID(*input.IconID) {
		return "", ErrNotFound
	}
	// A new workspace has no cover upload yet: its image cover comes after.
	if input.Cover.IsImage() || input.IconAsset != "" {
		return "", ErrCoverImage
	}
	// Workspaces themselves do not consume storage bytes, so they miss the
	// gateStorageTx path used by files and materials. Still enforce lifecycle.
	status, err := s.accountAccess(ctx, tx, userID)
	if err != nil {
		return "", err
	}
	if err := status.Err(); err != nil {
		return "", err
	}
	if _, err := s.gateWorkspacesTx(ctx, tx, userID); err != nil {
		return "", err
	}
	embed, err := s.newWorkspaceEmbedding(ctx)
	if err != nil {
		return "", err
	}
	id := uid("ws")
	kind := input.Kind
	if kind == "" {
		kind = WorkspacePersonal
	}
	if err := s.insertWorkspaceTx(ctx, tx, id, userID, input.Name, input.Tags, kind, embed); err != nil {
		return "", err
	}
	if err := setWorkspaceAppearanceTx(ctx, tx, id, input); err != nil {
		return "", err
	}
	return id, nil
}

// setWorkspaceAppearanceTx applies a new workspace's optional icon,
// description and cover; omitted ones keep the column defaults. An image
// cover is a clone's copy of its source's (copyCoverTx).
func setWorkspaceAppearanceTx(ctx context.Context, tx pgx.Tx, id string, input WorkspaceCreate) error {
	if input.IconID == nil && input.Description == nil && input.Cover == nil {
		return nil
	}
	_, err := tx.Exec(ctx, `UPDATE workspaces SET icon_id=COALESCE($2,icon_id), description=COALESCE($3,description), cover=COALESCE($4::jsonb,cover) WHERE id=$1`,
		id, input.IconID, input.Description, input.Cover.Stored())
	return err
}

func (s *Store) insertWorkspaceTx(
	ctx context.Context,
	tx pgx.Tx,
	id, userID, name string,
	tags []TagRef,
	kind WorkspaceKind,
	embed workspaceEmbedding,
) error {
	if _, err := tx.Exec(ctx, `INSERT INTO workspaces
			(id, user_id, name, privacy, share_role, kind,
			 embedding_provider_slug, embedding_model_slug, embedding_model_version, embedding_dim)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
		id, userID, name, PrivacyPrivate, ShareViewer, kind,
		embed.Pin.ProviderSlug, embed.Pin.ModelSlug, embed.Pin.Version, embed.Dim); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ($1,$2,'owner')`,
		id, userID); err != nil {
		return err
	}
	if err := syncEntityTags(ctx, tx, userID, "workspace", id, tags); err != nil {
		return err
	}
	return nil
}

// entityTagColumn maps a catalog tag kind to the entity_tags column holding its
// reference. Adding a taggable type means adding a nullable FK column here and
// in the migration, which is the point: the previous polymorphic (kind,
// entity_id) pair accepted anything and referenced nothing.
func entityTagColumn(kind string) (string, error) {
	switch kind {
	case "workspace":
		return "workspace_id", nil
	case "material":
		return "material_id", nil
	default:
		return "", fmt.Errorf("untaggable entity kind %q", kind)
	}
}

// syncEntityTags reconciles the tag set for one entity to exactly `refs`, inside
// a transaction. It resolves each ref to a catalog tag (reusing the
// referenced/matched row so its metadata survives), then adds the missing links
// and drops links no longer present. Catalog rows are never deleted here — they
// outlive the entities that reference them.
func syncEntityTags(ctx context.Context, tx pgx.Tx, userID, kind, entityID string, refs []TagRef) error {
	column, err := entityTagColumn(kind)
	if err != nil {
		return err
	}
	ids := make([]string, 0, len(refs))
	seen := map[string]bool{}
	for _, r := range refs {
		value := strings.TrimSpace(r.Value)
		if value == "" {
			continue
		}
		tagID, err := resolveTag(ctx, tx, userID, kind, r.ID, value)
		if err != nil {
			return err
		}
		if !seen[tagID] {
			seen[tagID] = true
			ids = append(ids, tagID)
		}
	}
	// Drop links this entity no longer has (empty ids clears them all).
	if _, err := tx.Exec(ctx,
		`DELETE FROM entity_tags WHERE `+column+`=$1 AND NOT (tag_id = ANY($2))`,
		entityID, ids); err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := tx.Exec(ctx,
			`INSERT INTO entity_tags (`+column+`, tag_id) VALUES ($1,$2)
				ON CONFLICT DO NOTHING`,
			entityID, id); err != nil {
			return err
		}
	}
	return nil
}

// resolveTag maps one incoming tag ref to a catalog tag id. A valid id owned by
// this user+kind is reused as-is (preserving metadata); otherwise the tag is
// found-or-created by (user, kind, lower(name)).
func resolveTag(ctx context.Context, tx pgx.Tx, userID, kind string, id *string, value string) (string, error) {
	if id != nil && *id != "" {
		var existing string
		err := tx.QueryRow(ctx,
			`SELECT id FROM tags WHERE id=$1 AND user_id=$2 AND kind=$3`,
			*id, userID, kind).Scan(&existing)
		if err == nil {
			return existing, nil
		}
		if !isNoRows(err) {
			return "", err
		}
		// Unknown / not-owned id: fall back to resolving by value.
	}
	var tagID string
	err := tx.QueryRow(ctx, `
		WITH ins AS (
			INSERT INTO tags (id, user_id, kind, name) VALUES ($1,$2,$3,$4)
			ON CONFLICT (user_id, kind, lower(name)) DO NOTHING
			RETURNING id
		)
		SELECT id FROM ins
		UNION ALL
		SELECT id FROM tags WHERE user_id=$2 AND kind=$3 AND lower(name)=lower($4)
		LIMIT 1`,
		uid("tag"), userID, kind, value).Scan(&tagID)
	return tagID, err
}

// ListTags returns the user's tag catalog for one kind — the source for the
// client-side "reuse existing tag" autocomplete.
func (s *Store) ListTags(ctx context.Context, userID, kind string) ([]Tag, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT id, name FROM tags WHERE user_id=$1 AND kind=$2 ORDER BY name`, userID, kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Tag{}
	for rows.Next() {
		var t Tag
		if err := rows.Scan(&t.ID, &t.Value); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) UpdateWorkspace(ctx context.Context, userID, id string, p WorkspacePatch) (Workspace, error) {
	if p.IconID != nil && !ValidIconID(*p.IconID) {
		return Workspace{}, ErrNotFound
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Workspace{}, err
	}
	defer tx.Rollback(ctx)
	ownerID, err := s.lockWorkspaceMemberEditorTx(ctx, tx, id, userID)
	if err != nil {
		return Workspace{}, err
	}
	// Auto process (human frontend error-handling, 2026-10-21) is the owner's
	// alone; editors keep every other setting here. The kind is fixed at
	// creation (Epo 2026-12-01).
	if p.AutoProcess != nil && userID != ownerID {
		return Workspace{}, ErrForbidden
	}
	// Removing the cover alone is a recovery action a frozen account keeps.
	clearsCoverOnly := p.ClearCover && p.Cover == nil && p.Name == nil && p.Description == nil &&
		p.AutoProcess == nil && p.IconID == nil && p.IconAsset == nil && p.Tags == nil
	if !clearsCoverOnly {
		if err := s.assertEditableTx(ctx, tx, ownerID, userID); err != nil {
			return Workspace{}, err
		}
	}
	// The row is locked (lockWorkspaceMemberEditorTx).
	var storedCover *cover.Cover
	var storedIcon string
	if err := tx.QueryRow(ctx, `SELECT cover,COALESCE(icon_asset_id,'') FROM workspaces WHERE id=$1`, id).Scan(&storedCover, &storedIcon); err != nil {
		return Workspace{}, err
	}

	nextIcon := storedIcon
	if p.IconAsset != nil {
		nextIcon = *p.IconAsset
	}
	nextCover := storedCover
	if p.Cover != nil || p.ClearCover {
		nextCover = p.Cover
	}
	if nextCover.IsImage() && nextCover.Asset == nextIcon {
		return Workspace{}, ErrCoverImage
	}
	owner := coverOwner{workspaceID: id}
	if nextIcon != storedIcon && nextIcon != "" {
		if err := activateArtworkTx(ctx, tx, owner, nextIcon); err != nil {
			return Workspace{}, err
		}
	}
	if nextCover.IsImage() && !keepsImage(storedCover, nextCover) {
		if err := activateArtworkTx(ctx, tx, owner, nextCover.Asset); err != nil {
			return Workspace{}, err
		}
	}
	ct, err := tx.Exec(ctx, `UPDATE workspaces SET
		icon_asset_id=NULLIF($8,''),
		name=COALESCE($2,name), description=COALESCE($3,description),
		auto_process=COALESCE($4,auto_process), icon_id=COALESCE($5,icon_id),
		cover=CASE WHEN $7 THEN NULL ELSE COALESCE($6::jsonb,cover) END WHERE id=$1`,
		id, p.Name, p.Description, p.AutoProcess, p.IconID, p.Cover.Stored(), p.ClearCover, nextIcon)
	if err != nil {
		return Workspace{}, err
	}
	if ct.RowsAffected() == 0 {
		return Workspace{}, ErrNotFound
	}
	if p.Cover != nil || p.ClearCover || p.IconAsset != nil {
		if err := pruneArtworkTx(ctx, tx, owner, nextCover, nextIcon); err != nil {
			return Workspace{}, err
		}
	}
	if p.Tags != nil {
		// Workspace tags live in the owner's tag namespace whoever edits them.
		if err := syncEntityTags(ctx, tx, ownerID, "workspace", id, *p.Tags); err != nil {
			return Workspace{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return Workspace{}, err
	}
	return s.GetWorkspace(ctx, userID, id)
}

func (s *Store) UpdateWorkspaceSharing(
	ctx context.Context,
	userID, id string,
	privacy *Privacy,
	shareRole *ShareRole,
) (Workspace, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Workspace{}, err
	}
	defer tx.Rollback(ctx)
	ownerID, err := s.lockWorkspaceMemberEditorTx(ctx, tx, id, userID)
	if err != nil {
		return Workspace{}, err
	}
	// Widening exposure is an edit, refused when the actor or the owner is
	// frozen; narrowing is a recovery action and always allowed.
	var current Privacy
	var currentShare ShareRole
	if err := tx.QueryRow(ctx, `SELECT privacy, share_role FROM workspaces WHERE id=$1`, id).
		Scan(&current, &currentShare); err != nil {
		if isNoRows(err) {
			return Workspace{}, ErrNotFound
		}
		return Workspace{}, err
	}
	// Widening is a more permissive nonmember grant (a private workspace grants
	// nothing whatever its dormant share role) or a broader audience: link to
	// public puts the workspace on Explore.
	next, nextShare := current, currentShare
	if privacy != nil {
		next = *privacy
	}
	if shareRole != nil {
		nextShare = *shareRole
	}
	widens := roleRank(nonmemberGrant(next, nextShare)) > roleRank(nonmemberGrant(current, currentShare)) ||
		(next == PrivacyPublic && current != PrivacyPublic)
	if widens {
		if err := s.assertEditableTx(ctx, tx, ownerID, userID); err != nil {
			return Workspace{}, err
		}
	}
	ct, err := tx.Exec(ctx, `UPDATE workspaces SET
		privacy=COALESCE($2,privacy), share_role=COALESCE($3,share_role) WHERE id=$1`,
		id, privacy, shareRole)
	if err != nil {
		return Workspace{}, err
	}
	if ct.RowsAffected() == 0 {
		return Workspace{}, ErrNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return Workspace{}, err
	}
	return s.GetWorkspace(ctx, userID, id)
}

func (s *Store) DeleteWorkspace(ctx context.Context, userID, id string) error {
	_, err := s.DeleteWorkspaceWithResult(ctx, userID, id)
	return err
}

func (s *Store) DeleteWorkspaceWithResult(ctx context.Context, userID, id string) ([]NotificationRemoval, error) {
	return s.deleteWorkspaceWithResult(ctx, userID, id, true)
}

func (s *Store) deleteWorkspaceWithResult(
	ctx context.Context,
	userID, id string,
	checkActiveSession bool,
) ([]NotificationRemoval, error) {
	if err := s.AssertWorkspaceOwner(ctx, userID, id); err != nil {
		return nil, err
	}
	starter := cloneTxStarter(s.pool)
	unlock := func() {}
	if checkActiveSession {
		conn, release, err := s.lockWorkspaceCloneSource(ctx, id, false)
		if err != nil {
			return nil, err
		}
		starter = conn
		unlock = release
	}
	defer unlock()
	tx, err := starter.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	removed, err := s.deleteWorkspaceWithResultTx(ctx, tx, userID, id, checkActiveSession)
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return removed, nil
}

// deleteWorkspaceWithResultTx removes one workspace inside the caller's
// transaction. Account purge uses this form so all owned content and the user
// tombstone commit atomically; the public deletion path owns and commits its
// own transaction above.
func (s *Store) deleteWorkspaceWithResultTx(
	ctx context.Context,
	tx pgx.Tx,
	userID, id string,
	checkActiveSession bool,
) ([]NotificationRemoval, error) {
	ownerID, err := s.storageOwnerTx(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if ownerID != userID {
		return nil, ErrForbidden
	}
	if checkActiveSession {
		if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
			return nil, err
		}
	}
	if err := s.lockStorageRowTx(ctx, tx, ownerID); err != nil {
		return nil, err
	}
	// Deleting the workspace ends its request/ingest leases immediately. Keep
	// open provider-call rows intact: a provider response that already happened
	// must still be recorded after the session is released.
	if _, err := tx.Exec(ctx, `WITH released AS (
		UPDATE provider_sessions
		SET status='released', settled_at=now()
		WHERE workspace_id=$1 AND status='open'
		RETURNING actor_user_id, reserved_micros
	), totals AS (
		SELECT actor_user_id, sum(reserved_micros)::bigint AS reserved_micros
		FROM released GROUP BY actor_user_id
	)
	UPDATE user_credits credits
	SET reserved_micros=greatest(0, credits.reserved_micros-totals.reserved_micros),
		updated_at=now()
	FROM totals WHERE credits.user_id=totals.actor_user_id`, id); err != nil {
		return nil, err
	}
	rows, err := tx.Query(ctx, `SELECT user_id, id
		FROM notifications WHERE workspace_id=$1`, id)
	if err != nil {
		return nil, err
	}
	removed := []NotificationRemoval{}
	for rows.Next() {
		var item NotificationRemoval
		if err := rows.Scan(&item.UserID, &item.ID); err != nil {
			rows.Close()
			return nil, err
		}
		removed = append(removed, item)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	if _, err := tx.Exec(ctx, `DELETE FROM workspaces WHERE id=$1`, id); err != nil {
		return nil, err
	}
	// The workspace's blob objects are queued by the cascade's delete triggers,
	// and its retrieval index cascades away with it now that rag_* lives in this
	// schema — no teardown job to lose.
	return removed, nil
}

/* ----------------------------------------------------------- topics/files */

const chFiles = `COALESCE((SELECT array_agg(f.id ORDER BY f.position, f.added_at DESC) FROM files f WHERE f.topic_id=c.id AND f.trashed_at IS NULL), '{}')`

// TopicInWorkspace reports whether the topic belongs to the workspace.
func (s *Store) TopicInWorkspace(ctx context.Context, topicID, wsID string) (bool, error) {
	var ok bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM topics WHERE id=$1 AND workspace_id=$2)`, topicID, wsID).Scan(&ok)
	return ok, err
}

// topicCols reads a Topic from topics c, with its live files in order.
const topicCols = `c.id, c.workspace_id, c.name, c.description, c.position, ` + chFiles

func scanTopic(row pgx.Row) (Topic, error) {
	var c Topic
	err := row.Scan(&c.ID, &c.WorkspaceID, &c.Name, &c.Description, &c.Order, &c.FileIDs)
	return c, err
}

func (s *Store) ListTopics(ctx context.Context, wsID string) ([]Topic, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+topicCols+`
		FROM topics c WHERE c.workspace_id=$1 ORDER BY c.position`, wsID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Topic{}
	for rows.Next() {
		c, err := scanTopic(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *Store) AddTopic(ctx context.Context, wsID, actorID, name, description string) (Topic, error) {
	id := uid("tp")
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Topic{}, err
	}
	defer tx.Rollback(ctx)
	if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, wsID, actorID); err != nil {
		return Topic{}, err
	}
	topic, err := s.addTopicTx(ctx, tx, wsID, id, name, description)
	if err != nil {
		return Topic{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Topic{}, err
	}
	return topic, nil
}

// addTopicTx appends a topic; the caller holds the workspace's editor lock.
func (s *Store) addTopicTx(ctx context.Context, tx pgx.Tx, wsID, id, name, description string) (Topic, error) {
	pos, err := s.nextTopicPositionTx(ctx, tx, wsID)
	if err != nil {
		return Topic{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO topics (id, workspace_id, name, description, position) VALUES ($1,$2,$3,$4,$5)`,
		id, wsID, name, description, pos); err != nil {
		return Topic{}, err
	}
	return Topic{ID: id, WorkspaceID: wsID, Name: name, Description: description, Order: pos, FileIDs: []string{}}, nil
}

func (s *Store) UpdateTopic(ctx context.Context, actorID, id string, p TopicPatch) (Topic, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Topic{}, err
	}
	defer tx.Rollback(ctx)
	var wsID string
	if err := tx.QueryRow(ctx, `SELECT workspace_id FROM topics WHERE id=$1`, id).
		Scan(&wsID); err != nil {
		if isNoRows(err) {
			return Topic{}, ErrNotFound
		}
		return Topic{}, err
	}
	if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, wsID, actorID); err != nil {
		return Topic{}, err
	}
	ct, err := tx.Exec(ctx, `UPDATE topics SET name=COALESCE($2,name),
		description=COALESCE($3,description), position=COALESCE($4,position)
		WHERE id=$1 AND workspace_id=$5`,
		id, p.Name, p.Description, p.Order, wsID)
	if err != nil {
		return Topic{}, err
	}
	if ct.RowsAffected() == 0 {
		return Topic{}, ErrNotFound
	}
	c, err := scanTopic(tx.QueryRow(ctx, `SELECT `+topicCols+` FROM topics c WHERE c.id=$1`, id))
	if err != nil {
		return Topic{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Topic{}, err
	}
	return c, nil
}

func (s *Store) ReorderTopics(ctx context.Context, actorID, wsID string, ids []string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, wsID, actorID); err != nil {
		return err
	}
	for i, id := range ids {
		ct, err := tx.Exec(ctx, `UPDATE topics SET position=$2
			WHERE id=$1 AND workspace_id=$3`, id, i, wsID)
		if err != nil {
			return err
		}
		if ct.RowsAffected() != 1 {
			return ErrNotFound
		}
	}
	return tx.Commit(ctx)
}

// ReorderContent atomically moves content into a topic (or the unfiled
// bucket) and assigns one shared order across files and materials.
func (s *Store) ReorderContent(ctx context.Context, wsID, actorID string, topicID *string, items []ContentOrderItem) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, wsID, actorID); err != nil {
		return err
	}

	if topicID != nil {
		var valid bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(
			SELECT 1 FROM topics WHERE id=$1 AND workspace_id=$2
		)`, *topicID, wsID).Scan(&valid); err != nil {
			return err
		}
		if !valid {
			return ErrNotFound
		}
	}

	seen := make(map[string]struct{}, len(items))
	for position, item := range items {
		key := item.Type + ":" + item.ID
		if _, exists := seen[key]; exists {
			return fmt.Errorf("duplicate content item %q", item.ID)
		}
		seen[key] = struct{}{}

		var table string
		switch item.Type {
		case "file":
			table = "files"
		case "material":
			table = "materials"
		default:
			return fmt.Errorf("unsupported content type %q", item.Type)
		}
		ct, err := tx.Exec(ctx, `UPDATE `+table+`
			SET topic_id=$1, position=$2
			WHERE id=$3 AND workspace_id=$4 AND trashed_at IS NULL`, topicID, position, item.ID, wsID)
		if err != nil {
			return err
		}
		if ct.RowsAffected() != 1 {
			return ErrNotFound
		}
	}
	return tx.Commit(ctx)
}

// DeleteTopic removes the topic; files keep existing (ON DELETE SET NULL
// unfiles them) per the product rule.
func (s *Store) DeleteTopic(ctx context.Context, actorID, id string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var wsID string
	if err := tx.QueryRow(ctx, `SELECT workspace_id FROM topics WHERE id=$1`, id).
		Scan(&wsID); err != nil {
		if isNoRows(err) {
			return ErrNotFound
		}
		return err
	}
	if _, err := s.lockWorkspaceEditorRecoveryTx(ctx, tx, wsID, actorID); err != nil {
		return err
	}
	ct, err := tx.Exec(ctx, `DELETE FROM topics WHERE id=$1 AND workspace_id=$2`, id, wsID)
	if err != nil {
		return err
	}
	if ct.RowsAffected() != 1 {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}

// previewUrl is a presence marker shaped like the historical route; the
// fetchable URL comes from the links endpoint.
const fileCols = `id, COALESCE(workspace_id, ''), topic_id, position, name, kind, size_bytes, added_at, status, indexed, COALESCE(blob_path, '') <> '',
	CASE WHEN status='ready' AND (kind='pdf' AND blob_path IS NOT NULL)
		THEN '/api/files/' || id || '/preview' END,
	revision, provenance, index_limit, COALESCE(thumbnail_key, ''), preview, user_id, hidden, film_display`

// fileListCols is fileCols qualified for joins.
const fileListCols = `f.id, COALESCE(f.workspace_id, ''), f.topic_id, f.position, f.name, f.kind, f.size_bytes, f.added_at, f.status, f.indexed, COALESCE(f.blob_path, '') <> '',
	CASE WHEN f.status='ready' AND (f.kind='pdf' AND f.blob_path IS NOT NULL)
		THEN '/api/files/' || f.id || '/preview' END,
	f.revision, f.provenance, f.index_limit, COALESCE(f.thumbnail_key, ''), f.preview, f.user_id, f.hidden, f.film_display`

func scanFile(row pgx.Row) (File, error) {
	var f File
	var provenance []byte
	err := row.Scan(&f.ID, &f.WorkspaceID, &f.TopicID, &f.Position, &f.Name, &f.Kind, &f.SizeBytes, &f.AddedAt, &f.Status, &f.Indexed, &f.HasBytes, &f.PreviewURL, &f.Revision, &provenance, &f.IndexLimit, &f.ThumbnailKey, &f.Preview, &f.PayerID, &f.Hidden, &f.FilmDisplay)
	if err == nil {
		f.Provenance, err = decodeProvenance(provenance)
	}
	return f, err
}

// decodeProvenance reads the stored jsonb; absent provenance stays nil.
func decodeProvenance(raw []byte) (*Provenance, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	var record Provenance
	if err := json.Unmarshal(raw, &record); err != nil {
		return nil, err
	}
	return &record, nil
}

func (s *Store) ListFiles(ctx context.Context, userID, wsID string) ([]File, error) {
	// A failed file's error id goes only to the members who see the Indexing
	// tab, the owner and editors (human frontend error-handling, 2026-10-21).
	errorIDs := false
	if wsID != "" && userID != "" {
		role, err := s.WorkspaceRole(ctx, userID, wsID)
		if err != nil {
			return nil, err
		}
		errorIDs = RoleCanEdit(role)
	}
	cols := fileListCols + `, CASE WHEN $1::bool AND f.status='failed' THEN COALESCE(f.failure_trace_id,'') ELSE '' END`
	q := `SELECT ` + cols + ` FROM files f WHERE f.trashed_at IS NULL`
	args := []any{errorIDs}
	if wsID != "" {
		// Hidden files are listed only to the workspace's owners and editors.
		q += ` AND f.workspace_id=$2 AND workspace_item_visible(f.hidden, f.workspace_id, $3)`
		args = append(args, wsID, userID)
	} else if userID != "" {
		q = `SELECT ` + cols + ` FROM files f JOIN workspaces w ON w.id=f.workspace_id WHERE w.user_id=$2 AND f.trashed_at IS NULL`
		args = append(args, userID)
	}
	q += ` ORDER BY f.position, f.added_at DESC`
	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []File{}
	for rows.Next() {
		var errorID string
		f, err := scanFile(withExtra{rows, []any{&errorID}})
		if err != nil {
			return nil, err
		}
		f.ErrorID = errorID
		out = append(out, f)
	}
	return out, rows.Err()
}

// SourceItem is a workspace item a material may be made from: a file or a
// top-level material of any kind. Indexed says it has retrieval chunks; a
// quiz or flashcard set never has.
type SourceItem struct {
	ID, Name string
	TopicID  *string
	Indexed  bool
}

// SourceItems lists the workspace's untrashed files, then its untrashed
// top-level materials, each in workspace order.
func (s *Store) SourceItems(ctx context.Context, wsID string) ([]SourceItem, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, name, topic_id, indexed FROM (
		SELECT f.id, f.name, f.topic_id, f.indexed, 0 AS src, f.position, f.added_at AS at
		FROM files f WHERE f.workspace_id=$1 AND f.trashed_at IS NULL
		UNION ALL
		SELECT m.id, m.title, m.topic_id, EXISTS(
			SELECT 1 FROM rag_material_contents mc JOIN rag_chunks c ON c.content_id=mc.content_id
			WHERE mc.material_id=m.id), 1, m.position, m.created_at
		FROM materials m WHERE m.workspace_id=$1 AND m.trashed_at IS NULL AND m.parent_material_id IS NULL AND m.assignment_id IS NULL
	) items ORDER BY src, position, at`, wsID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SourceItem{}
	for rows.Next() {
		var item SourceItem
		if err := rows.Scan(&item.ID, &item.Name, &item.TopicID, &item.Indexed); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

// VisibleSourceItems is SourceItems as viewer may read them: a reader's
// generation draws on nothing hidden from them.
func (s *Store) VisibleSourceItems(ctx context.Context, wsID, viewer string) ([]SourceItem, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, name, topic_id, indexed FROM (
		SELECT f.id, f.name, f.topic_id, f.indexed, 0 AS src, f.position, f.added_at AS at
		FROM files f WHERE f.workspace_id=$1 AND f.trashed_at IS NULL
			AND workspace_item_visible(f.hidden, f.workspace_id, $2)
		UNION ALL
		SELECT m.id, m.title, m.topic_id, EXISTS(
			SELECT 1 FROM rag_material_contents mc JOIN rag_chunks c ON c.content_id=mc.content_id
			WHERE mc.material_id=m.id), 1, m.position, m.created_at
		FROM materials m WHERE m.workspace_id=$1 AND m.trashed_at IS NULL AND m.parent_material_id IS NULL AND m.assignment_id IS NULL
			AND workspace_item_visible(`+materialHiddenSQL+`, m.workspace_id, $2)
	) items ORDER BY src, position, at`, wsID, viewer)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SourceItem{}
	for rows.Next() {
		var item SourceItem
		if err := rows.Scan(&item.ID, &item.Name, &item.TopicID, &item.Indexed); err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func (s *Store) GetFile(ctx context.Context, id string) (File, error) {
	f, err := scanFile(s.pool.QueryRow(ctx, `SELECT `+fileCols+` FROM files WHERE id=$1 AND trashed_at IS NULL`, id))
	if isNoRows(err) {
		return f, ErrNotFound
	}
	return f, err
}

// FilePatch carries the mutable fields for a file rename / re-file.
type FilePatch struct {
	FilmDisplay *FilmDisplay
	Name        *string
	TopicID     **string // double pointer: nil = leave, &nil = clear, &&v = set
}

func nextContentPosition(ctx context.Context, q rowQueryer, wsID string, topicID *string) (int64, error) {
	var position int64
	err := q.QueryRow(ctx, `SELECT COALESCE(MAX(position), -1) + 1 FROM (
		SELECT position FROM files
			WHERE workspace_id=$1 AND topic_id IS NOT DISTINCT FROM $2
		UNION ALL
		SELECT position FROM materials
			WHERE workspace_id=$1 AND topic_id IS NOT DISTINCT FROM $2
	) content`, wsID, topicID).Scan(&position)
	return position, err
}

// ErrFileExtensionChanged refuses a rename to another extension.
var ErrFileExtensionChanged = errors.New("a rename keeps the file's extension")

func (s *Store) UpdateFile(ctx context.Context, actorID, id string, p FilePatch) (File, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return File{}, err
	}
	defer tx.Rollback(ctx)
	var wsID, payerID string
	// A submission keeps its name as handed in (Epo 2026-11-25).
	if err := tx.QueryRow(ctx, `SELECT COALESCE(workspace_id, ''), user_id FROM files
		WHERE id=$1 AND trashed_at IS NULL AND submission_position IS NULL AND bank_question_id IS NULL`, id).
		Scan(&wsID, &payerID); err != nil {
		if isNoRows(err) {
			return File{}, ErrNotFound
		}
		return File{}, err
	}
	if _, err := s.lockFileEditorMutationTx(ctx, tx, wsID, payerID, actorID); err != nil {
		return File{}, err
	}
	// Nobody edits what a frozen account pays for.
	if err := s.assertEditableTx(ctx, tx, payerID); err != nil {
		return File{}, HideOtherAccountLock(err, actorID)
	}
	// A standalone file has no topics to be filed in.
	if wsID == "" && p.TopicID != nil {
		return File{}, ErrNotFound
	}
	if p.FilmDisplay != nil {
		result, err := tx.Exec(ctx, `UPDATE files SET film_display=$3
 WHERE id=$1 AND workspace_id IS NOT DISTINCT FROM NULLIF($2,'') AND trashed_at IS NULL AND kind='film'`, id, wsID, p.FilmDisplay)
		if err != nil {
			return File{}, err
		}
		if result.RowsAffected() == 0 {
			return File{}, ErrNotFound
		}
	}
	if p.Name != nil {
		// A rename keeps the file's extension, which names its kind and the
		// checks its upload passed (Epo 2026-10-24, Q346). It is compared
		// under the row lock: a legacy conversion changes the ending too.
		var current string
		err := tx.QueryRow(ctx, `SELECT name FROM files
			WHERE id=$1 AND workspace_id IS NOT DISTINCT FROM NULLIF($2, '') AND trashed_at IS NULL FOR UPDATE`, id, wsID).Scan(&current)
		if isNoRows(err) {
			return File{}, ErrNotFound
		}
		if err != nil {
			return File{}, err
		}
		if sourceupload.Extension(*p.Name) != sourceupload.Extension(current) {
			return File{}, ErrFileExtensionChanged
		}
		if _, err := tx.Exec(ctx, `UPDATE files SET name=$2 WHERE id=$1`, id, *p.Name); err != nil {
			return File{}, err
		}
	}
	if p.TopicID != nil {
		if *p.TopicID != nil {
			var valid bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(
				SELECT 1 FROM topics WHERE id=$1 AND workspace_id=$2
			)`, **p.TopicID, wsID).Scan(&valid); err != nil {
				return File{}, err
			}
			if !valid {
				return File{}, ErrNotFound
			}
		}
		position, err := nextContentPosition(ctx, tx, wsID, *p.TopicID)
		if err != nil {
			return File{}, err
		}
		if _, err := tx.Exec(ctx, `UPDATE files SET topic_id=$2, position=$3
			WHERE id=$1 AND workspace_id=$4 AND trashed_at IS NULL`, id, *p.TopicID, position, wsID); err != nil {
			return File{}, err
		}
	}
	f, err := scanFile(tx.QueryRow(ctx, `SELECT `+fileCols+`
		FROM files WHERE id=$1 AND trashed_at IS NULL`, id))
	if err != nil {
		if isNoRows(err) {
			return File{}, ErrNotFound
		}
		return File{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return File{}, err
	}
	return f, nil
}

/* ------------------------------------------------------------- materials */

const materialCols = `id, COALESCE(created_by,''), owner_user_id, COALESCE(workspace_id,''), workspace_name, kind, title, content, topic_id, position, scope_topics, scope_file_names, privacy, color, created_at, updated_at, revision, size_bytes, node_count, max_depth, provenance, COALESCE(parent_material_id,''), hidden, COALESCE(practice_workspace_id,''), practice_topic_id, COALESCE(canvas_workspace_id,''), COALESCE(assignment_id,''), cover, note_font`
const materialColsM = `m.id, COALESCE(m.created_by,''), m.owner_user_id, COALESCE(m.workspace_id,''), m.workspace_name, m.kind, m.title, m.content, m.topic_id, m.position, m.scope_topics, m.scope_file_names, m.privacy, m.color, m.created_at, m.updated_at, m.revision, m.size_bytes, m.node_count, m.max_depth, m.provenance, COALESCE(m.parent_material_id,''), m.hidden, COALESCE(m.practice_workspace_id,''), m.practice_topic_id, COALESCE(m.canvas_workspace_id,''), COALESCE(m.assignment_id,''), m.cover, m.note_font`

func scanMaterial(row pgx.Row) (Material, error) {
	var mt Material
	var provenance []byte
	err := row.Scan(&mt.ID, &mt.CreatedBy, &mt.OwnerUserID, &mt.WorkspaceID, &mt.WorkspaceName, &mt.Kind, &mt.Title, &mt.Content, &mt.TopicID, &mt.Position, &mt.ScopeTopics, &mt.ScopeFileNames, &mt.Privacy, &mt.Color, &mt.CreatedAt, &mt.UpdatedAt, &mt.Revision, &mt.SizeBytes, &mt.NodeCount, &mt.MaxDepth, &provenance, &mt.ParentMaterialID, &mt.Hidden, &mt.PracticeWorkspaceID, &mt.PracticeTopicID, &mt.CanvasWorkspaceID, &mt.AssignmentID, &mt.Cover, &mt.NoteFont)
	if mt.ScopeTopics == nil {
		mt.ScopeTopics = []string{}
	}
	if mt.ScopeFileNames == nil {
		mt.ScopeFileNames = []string{}
	}
	if err == nil {
		mt.Provenance, err = decodeProvenance(provenance)
	}
	return mt, err
}

func (s *Store) CreateMaterial(ctx context.Context, mt Material) (Material, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Material{}, err
	}
	defer tx.Rollback(ctx)
	id, err := s.createWrittenMaterialTx(ctx, tx, mt)
	if err != nil {
		return Material{}, err
	}
	mt.ID = id
	if _, err := s.makeGradedQuizTx(ctx, tx, mt, time.Now()); err != nil {
		return Material{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Material{}, err
	}
	return s.GetMaterial(ctx, id)
}

// createWrittenMaterialTx is createMaterialTx for content the caller wrote,
// not copied: a quiz whose canvas names another item's picture is refused, as
// its save would be (Epo 2026-12-23, LF-L3). The new quiz holds no picture yet,
// so any row there is another's; a picture with no row is the caller's to add,
// or shows as missing.
func (s *Store) createWrittenMaterialTx(ctx context.Context, tx pgx.Tx, mt Material) (string, error) {
	id, err := s.createMaterialTx(ctx, tx, mt)
	if err != nil || mt.Kind != "quiz" {
		return id, err
	}
	pictures, err := materialdoc.CanvasPictureIDs(mt.Content)
	if err != nil {
		return "", err
	}
	return id, checkCanvasPicturesTx(ctx, tx, pictures, func(EditorAsset) bool { return false })
}

// createMaterialTx validates, gates and inserts one material inside the
// caller's transaction so a receipt or sibling row can commit with it.
func (s *Store) createMaterialTx(ctx context.Context, tx pgx.Tx, mt Material) (string, error) {
	if mt.ID == "" {
		mt.ID = uid("mat")
	}
	if mt.ScopeTopics == nil {
		mt.ScopeTopics = []string{}
	}
	if mt.ScopeFileNames == nil {
		mt.ScopeFileNames = []string{}
	}
	if mt.Privacy == "" {
		mt.Privacy = "private"
	}
	if mt.WorkspaceID != "" {
		mt.Privacy = "private"
	}
	if mt.Color == "" {
		mt.Color = "green"
	}
	if mt.ParentMaterialID != "" && (mt.Kind != "quiz" && mt.Kind != "flashcards" || mt.TopicID != nil) {
		return "", fmt.Errorf("%w: only an unfiled quiz or flashcard set can be embedded", materialdoc.ErrInvalid)
	}
	content, err := materialdoc.FromLegacyMarkdown(string(mt.Kind), mt.Content)
	if err != nil {
		return "", err
	}
	if err := materialdoc.ValidateKind(content, string(mt.Kind)); err != nil {
		return "", err
	}
	mt.Content = content
	metrics, err := materialdoc.Metrics(content)
	if err != nil {
		return "", err
	}
	if err := metrics.LimitError(); err != nil {
		return "", err
	}
	preview, err := materialdoc.Preview(string(mt.Kind), content)
	if err != nil {
		return "", err
	}
	var cardIDs []string
	if mt.Kind == "flashcards" {
		cards, err := materialdoc.ExtractFlashcards(content)
		if err != nil {
			return "", err
		}
		cardIDs = make([]string, len(cards))
		for i, card := range cards {
			cardIDs[i] = card.ID
		}
	}
	// The creator pays, in a workspace too (Sam 2026-10-18); an embedded
	// row is charged to its note's payer (Sam 2026-10-19). The payer is set
	// once at insert, so the unlocked read is stable.
	creatorID := mt.CreatedBy
	ownerID := creatorID
	if creatorID == "" {
		return "", ErrNotFound
	}
	if mt.ParentMaterialID != "" {
		err := tx.QueryRow(ctx, `SELECT owner_user_id FROM materials WHERE id=$1 AND trashed_at IS NULL`,
			mt.ParentMaterialID).Scan(&ownerID)
		if isNoRows(err) {
			return "", ErrNotFound
		}
		if err != nil {
			return "", err
		}
	}
	if mt.WorkspaceID != "" {
		if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, mt.WorkspaceID, creatorID, ownerID); err != nil {
			return "", err
		}
	} else if err := s.lockAccountSessionsTx(ctx, tx, creatorID, ownerID); err != nil {
		return "", err
	}
	storedSize, err := storageJSONSizeTx(ctx, tx, mt.Content)
	if err != nil {
		return "", err
	}
	var provenance []byte
	if mt.Provenance != nil {
		provenance, err = json.Marshal(mt.Provenance)
		if err != nil {
			return "", err
		}
	}
	// The attribution record is stored alongside the content, so the quota
	// gate has to see both.
	if err := s.gateStorageTx(ctx, tx, ownerID, storedSize+int64(len(provenance))); err != nil {
		return "", err
	}
	// A workspace note is dirty from birth: the scheduler indexes it once it
	// sits idle. Standalone notes are never indexed.
	var indexDirtyAt *time.Time
	if mt.Kind == "note" && mt.WorkspaceID != "" {
		now := time.Now().UTC()
		indexDirtyAt = &now
	}
	_, err = tx.Exec(ctx, `INSERT INTO materials
		(id, created_by, owner_user_id, workspace_id, workspace_name, kind, title, content,
		 topic_id, scope_topics, scope_file_names, privacy, color, node_count, max_depth, updated_by, provenance,
		 parent_material_id, index_dirty_at, preview, hidden, practice_workspace_id, practice_topic_id, canvas_workspace_id)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
		mt.ID, creatorID, ownerID, nullStr(mt.WorkspaceID), mt.WorkspaceName, mt.Kind,
		mt.Title, json.RawMessage(mt.Content), mt.TopicID, mt.ScopeTopics,
		mt.ScopeFileNames, mt.Privacy, mt.Color, metrics.NodeCount, metrics.MaxDepth, creatorID,
		provenance, nullStr(mt.ParentMaterialID), indexDirtyAt, preview, mt.Hidden, nullStr(mt.PracticeWorkspaceID), mt.PracticeTopicID, nullStr(mt.CanvasWorkspaceID))
	if err != nil {
		if uniqueConstraintName(err) == "materials_pkey" {
			return "", ErrMaterialIDTaken
		}
		return "", err
	}
	if mt.ParentMaterialID == "" {
		if err := markCreatedTx(ctx, tx, creatorID, OpenMaterial, mt.ID); err != nil {
			return "", err
		}
	}
	if mt.Kind == "flashcards" {
		if err := syncFlashcardCardsTx(ctx, tx, mt.ID, cardIDs); err != nil {
			return "", err
		}
	}
	return mt.ID, linkContentFilmsTx(ctx, tx, mt.ID, creatorID, mt.Content)
}

// ErrEmptyMaterial means a draft carried no questions, cards or diagram, or a
// note nothing but empty text (materialdoc.NoteIsBlank).
var ErrEmptyMaterial = errors.New("material content is empty")

// MaterialDraft is the kind-discriminated input the fixed Generate workflow
// and the chat create_material tool both persist through. The two entry
// points keep their own orchestration, model accounting and response shapes;
// only validation and persistence are shared.
type MaterialDraft struct {
	ID            string
	ActorUserID   string
	WorkspaceID   string
	WorkspaceName string
	Kind          MaterialKind
	Title         string
	// Quiz.
	Questions    json.RawMessage
	TimeLimitMin *int
	// Flashcards, as front/back pairs; ids are minted here.
	Cards []materialdoc.Card
	// Mindmap and diagram markdown (a mermaid block), or a note's document.
	Content string
	// Blank is a note an agent sent without content, stored as the blank note
	// a user's new note starts as (materialdoc.Empty), so it has no text.
	Blank bool
	// The topic the material is filed in; nil leaves it unfiled.
	TopicID *string
	// Or the topic's name: one of that name in any case is reused, else it
	// is created in the material's transaction. Exclusive with TopicID.
	TopicName string
	// A note's embedded quizzes and flashcard sets, created with it; their
	// references in Content already point at the draft ids.
	Embedded []EmbeddedDraft
	// A note's images an agent placed (library figures), or a quiz's figures
	// cropped from the paper it was read from (Make a quiz), stored before the
	// transaction and inserted with the material as its ready editor assets.
	Assets         []AgentAsset
	ScopeTopics    []string
	ScopeFileNames []string
	Color          UserColor
	// Hidden from the workspace's members from the start (a quiz made from
	// files, Epo 2026-11-03).
	Hidden bool
	// GradedQuiz: a quiz made with its graded quiz (Material.GradedQuiz).
	GradedQuiz *AssignmentForm
	// A reader's generated quiz: standalone, linked to this workspace and topic
	// for its maker's study reads (Material.PracticeWorkspaceID).
	PracticeWorkspaceID string
	PracticeTopicID     *string
	// AllowNoQuestions lets a quiz start with none (Make a quiz, when every
	// question it read goes to the room as incomplete).
	AllowNoQuestions bool
	// Library attribution; nil for a material built from workspace sources.
	Provenance *Provenance
}

// material builds the validated Plate document for the draft's kind. Empty
// generated output is refused here for every kind, so neither entry path can
// persist a blank artifact, except a note an agent asked for blank (Blank,
// Epo 2026-10-29).
func (d MaterialDraft) material() (Material, error) {
	mt := Material{
		ID: d.ID, CreatedBy: d.ActorUserID, WorkspaceID: d.WorkspaceID, WorkspaceName: d.WorkspaceName,
		Kind: d.Kind, Title: d.Title, ScopeTopics: d.ScopeTopics, ScopeFileNames: d.ScopeFileNames,
		Privacy: "private", Color: d.Color, Provenance: d.Provenance, TopicID: d.TopicID,
		Hidden: d.Hidden, PracticeWorkspaceID: d.PracticeWorkspaceID, PracticeTopicID: d.PracticeTopicID,
		GradedQuiz: d.GradedQuiz,
	}
	switch d.Kind {
	case "quiz":
		questions, err := decodeQuestions(d.Questions)
		if err != nil {
			return Material{}, err
		}
		if len(questions) == 0 && !d.AllowNoQuestions {
			return Material{}, ErrEmptyMaterial
		}
		content, err := materialdoc.QuizDocument(d.Questions, d.TimeLimitMin)
		if err != nil {
			return Material{}, err
		}
		mt.Content = content
	case "flashcards":
		if len(d.Cards) == 0 {
			return Material{}, ErrEmptyMaterial
		}
		cards := make([]materialdoc.Card, len(d.Cards))
		for i, card := range d.Cards {
			card.ID = uid("c")
			cards[i] = card
		}
		content, err := materialdoc.FlashcardsDocument(cards)
		if err != nil {
			return Material{}, err
		}
		mt.Content = content
	case "mindmap", "diagram":
		if strings.TrimSpace(materialdoc.IncomingMermaidSource(d.Content)) == "" {
			return Material{}, ErrEmptyMaterial
		}
		// A generator's ```mermaid fence becomes its document here, as the
		// insert would make it, so the written check below reads its source.
		content, err := materialdoc.FromLegacyMarkdown(string(d.Kind), d.Content)
		if err != nil {
			return Material{}, err
		}
		mt.Content = content
	case "note":
		empty, err := materialdoc.NoteIsBlank(d.Content)
		if err != nil {
			return Material{}, err
		}
		if empty && !d.Blank {
			return Material{}, ErrEmptyMaterial
		}
		mt.Content = d.Content
	default:
		return Material{}, fmt.Errorf("%w: unsupported material kind %q", materialdoc.ErrInvalid, d.Kind)
	}
	// A draft is new content a server writer made (an agent, Generate, Make a
	// quiz, the bank page's copy, the starter): at the caps an editor stops
	// at, with its embedded quizzes and sets.
	if err := materialdoc.CheckWritten(mt.Content); err != nil {
		return Material{}, err
	}
	for _, embedded := range d.Embedded {
		content, err := embedded.content()
		if err != nil {
			return Material{}, err
		}
		if err := materialdoc.CheckWritten(content); err != nil {
			return Material{}, err
		}
	}
	return mt, nil
}

func decodeQuestions(raw json.RawMessage) ([]json.RawMessage, error) {
	if len(bytes.TrimSpace(raw)) == 0 || string(bytes.TrimSpace(raw)) == "null" {
		return nil, nil
	}
	var questions []json.RawMessage
	if err := json.Unmarshal(raw, &questions); err != nil {
		return nil, fmt.Errorf("%w: questions must be an array", materialdoc.ErrInvalid)
	}
	return questions, nil
}

// CreateMaterialDraft persists a draft without a receipt (the Generate path,
// the bank page's copy and the starter workspace's note, with its embedded
// rows), and a quiz's graded quiz with it (makeGradedQuizTx).
func (s *Store) CreateMaterialDraft(ctx context.Context, draft MaterialDraft) (Material, error) {
	mt, err := draft.material()
	if err != nil {
		return Material{}, err
	}
	if draft.TopicName == "" && len(draft.Embedded) == 0 && len(draft.Assets) == 0 && draft.GradedQuiz == nil {
		return s.CreateMaterial(ctx, mt)
	}
	if draft.TopicName != "" && mt.TopicID != nil {
		return Material{}, fmt.Errorf("%w: topic id and topic name are exclusive", materialdoc.ErrInvalid)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Material{}, err
	}
	defer tx.Rollback(ctx)
	if draft.TopicName != "" {
		if mt.TopicID, err = s.resolveUploadTopicID(ctx, tx, mt.WorkspaceID, nil, draft.TopicName); err != nil {
			return Material{}, err
		}
	}
	id, err := s.createWrittenMaterialTx(ctx, tx, mt)
	if err != nil {
		return Material{}, err
	}
	mt.ID = id
	if err := s.createEmbeddedTx(ctx, tx, mt, draft.Embedded); err != nil {
		return Material{}, err
	}
	if len(draft.Assets) > 0 {
		// createMaterialTx locked the material's scope; the actor pays for
		// the images, as for the material.
		if err := s.insertAgentAssetsTx(ctx, tx, mt.WorkspaceID, id, draft.ActorUserID, draft.ActorUserID, draft.Assets); err != nil {
			return Material{}, err
		}
	}
	if _, err := s.makeGradedQuizTx(ctx, tx, mt, time.Now()); err != nil {
		return Material{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Material{}, err
	}
	return s.GetMaterial(ctx, id)
}

// CreateMaterialOperation persists a draft together with its durable receipt
// in one transaction (the chat create_material path). Admission of the same
// operation id is serialized across replicas: a committed receipt with the
// same request hash is returned as-is, a different request conflicts, and an
// in-flight duplicate waits on the advisory lock instead of inserting twice.
// created is false when the receipt was already there, so the caller deletes
// the objects of the draft's assets.
func (s *Store) CreateMaterialOperation(ctx context.Context, draft MaterialDraft, op AgentOperation) (_ AgentOperation, created bool, _ error) {
	mt, err := draft.material()
	if err != nil {
		return AgentOperation{}, false, err
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return AgentOperation{}, false, err
	}
	defer tx.Rollback(ctx)
	existing, err := lockAgentOperationTx(ctx, tx, op.ID, op.RequestHash)
	if err != nil {
		return AgentOperation{}, false, err
	}
	if existing != nil {
		return *existing, false, nil
	}
	id, err := s.createWrittenMaterialTx(ctx, tx, mt)
	if err != nil {
		return AgentOperation{}, false, err
	}
	mt.ID = id
	if err := s.createEmbeddedTx(ctx, tx, mt, draft.Embedded); err != nil {
		return AgentOperation{}, false, err
	}
	if len(draft.Assets) > 0 {
		// createMaterialTx locked the note's scope; the actor pays for the
		// images, as for the note.
		if err := s.insertAgentAssetsTx(ctx, tx, mt.WorkspaceID, id, draft.ActorUserID, draft.ActorUserID, draft.Assets); err != nil {
			return AgentOperation{}, false, err
		}
	}
	op.Kind = "create_material"
	op.Outcome = agenttools.OutcomeSucceeded
	op.Error = nil
	op.Effect = &agenttools.ResourceEffect{
		Operation:   agenttools.EffectCreated,
		OperationID: op.ID,
		Resource: agenttools.ResourceRef{
			Kind: agenttools.KindMaterial, ID: id, Title: mt.Title,
			MaterialKind: string(mt.Kind), WorkspaceID: mt.WorkspaceID,
		},
	}
	if err := insertAgentOperationTx(ctx, tx, op); err != nil {
		return AgentOperation{}, false, err
	}
	// Its Undo moves it to the trash (UndoFileStep).
	if err := markFileUndoTx(ctx, tx, &op, undoExpiry(time.Now().Unix())); err != nil {
		return AgentOperation{}, false, err
	}
	if err := tx.Commit(ctx); err != nil {
		return AgentOperation{}, false, err
	}
	return op, true, nil
}

// ReplayAgentOperation returns the committed receipt for an operation id when
// the same request was already applied, ErrNotFound when nothing was recorded
// yet, and ErrOperationConflict for a different request under that id.
func (s *Store) ReplayAgentOperation(ctx context.Context, id, requestHash string) (*AgentOperation, error) {
	op, err := getAgentOperation(ctx, s.pool, id)
	if err != nil {
		return nil, err
	}
	if op.RequestHash != requestHash {
		return nil, ErrOperationConflict
	}
	return op, nil
}

// AssistantMessageContext resolves the trusted identity behind a chat tool
// callback: who owns the conversation and which workspace it belongs to (""
// for an account conversation). A missing message (deleted turn or
// conversation) is ErrNotFound.
func (s *Store) AssistantMessageContext(ctx context.Context, messageID string) (userID, workspaceID, conversationID string, err error) {
	err = s.pool.QueryRow(ctx, `SELECT c.user_id, COALESCE(c.workspace_id, ''), c.id
		FROM messages m JOIN conversations c ON c.id=m.conversation_id
		WHERE m.id=$1 AND m.role='assistant'`, messageID).Scan(&userID, &workspaceID, &conversationID)
	if isNoRows(err) {
		err = ErrNotFound
	}
	return
}

// materialTitleTaken reports whether a material Files lists (items.go: a note,
// quiz or set, not trashed, embedded or a graded quiz's own) uses this title,
// trimmed and case-insensitive. Names may repeat (Epo 2026-11-20); this only
// numbers a name nobody typed. Empty workspace id is never taken.
func (s *Store) materialTitleTaken(ctx context.Context, workspaceID, title string) (bool, error) {
	if workspaceID == "" {
		return false, nil
	}
	var taken bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM materials
			WHERE workspace_id=$1 AND lower(btrim(title)) = lower(btrim($2::text))
				AND trashed_at IS NULL AND parent_material_id IS NULL AND assignment_id IS NULL
				AND kind IN ('note','quiz','flashcards')
		)`, workspaceID, title).Scan(&taken)
	return taken, err
}

// DisambiguateMaterialTitle returns desired if it is free, otherwise
// "desired 2", "desired 3", … until Files lists none by it; past that, desired
// as it is, since names may repeat.
func (s *Store) DisambiguateMaterialTitle(ctx context.Context, workspaceID, desired string) (string, error) {
	desired = strings.TrimSpace(desired)
	if desired == "" {
		desired = "Untitled"
	}
	desired = fieldlimits.Clamp(desired, fieldlimits.MaterialTitle)
	taken, err := s.materialTitleTaken(ctx, workspaceID, desired)
	if err != nil {
		return "", err
	}
	if !taken {
		return desired, nil
	}
	for n := 2; n < 10000; n++ {
		suffix := fmt.Sprintf(" %d", n)
		candidate := fieldlimits.Clamp(desired, fieldlimits.MaterialTitle-utf8.RuneCountInString(suffix)) + suffix
		taken, err = s.materialTitleTaken(ctx, workspaceID, candidate)
		if err != nil {
			return "", err
		}
		if !taken {
			return candidate, nil
		}
	}
	return desired, nil
}

func (s *Store) GetMaterial(ctx context.Context, id string) (Material, error) {
	mt, err := scanMaterial(s.pool.QueryRow(ctx, `SELECT `+materialCols+` FROM materials WHERE id=$1 AND trashed_at IS NULL`, id))
	if isNoRows(err) {
		return mt, ErrNotFound
	}
	return mt, err
}

// MaterialPatch is a partial update for a material. Only non-nil fields are
// written. Used for user-authored notes (title/content/scope edits) and filing
// a material under a topic.
type MaterialPatch struct {
	Description      *string
	ExpectedRevision *int64
	Title            *string
	NoteFont         *NoteFont
	Color            *UserColor
	Content          *string
	TopicID          **string // double pointer: nil = leave, &nil = unfile, &&v = set
	ScopeTopics      *[]string
	ScopeFileNames   *[]string
	Privacy          *Privacy
	// Cover replaces a quiz's or flashcard set's cover; ClearCover removes it.
	Cover      *cover.Cover
	ClearCover bool
	// Tags replaces the material's tags (Epo 2026-12-08), from the editor's
	// own tag list; shown on Explore and the public page, never in study.
	Tags      *[]TagRef
	UpdatedBy string
}

func (s *Store) UpdateMaterial(ctx context.Context, id string, p MaterialPatch) (Material, error) {
	sets := []string{}
	args := []any{}
	var contentKind, contentOwner string
	var contentCardIDs []string
	var contentBaseRevision int64
	var currentContent string
	var contentMetrics materialdoc.DocumentMetrics
	i := 1
	add := func(col string, val any) {
		sets = append(sets, fmt.Sprintf("%s=$%d", col, i))
		args = append(args, val)
		i++
	}
	if p.Title != nil {
		add("title", *p.Title)
	}
	if p.Description != nil {
		add("description", strings.TrimSpace(*p.Description))
	}
	if p.NoteFont != nil {
		add("note_font", *p.NoteFont)
	}
	if p.Color != nil {
		add("color", *p.Color)
	}
	coverChange := p.Cover != nil || p.ClearCover
	if coverChange {
		add("cover", p.Cover.Stored())
	}
	if p.Content != nil {
		if err := s.pool.QueryRow(ctx, `SELECT kind, revision, content, owner_user_id
			FROM materials WHERE id=$1 AND trashed_at IS NULL`, id).
			Scan(&contentKind, &contentBaseRevision, &currentContent, &contentOwner); err != nil {
			if isNoRows(err) {
				return Material{}, ErrNotFound
			}
			return Material{}, err
		}
		// A canvas's document is its room's projection alone
		// (ProjectMaterialContent): the board lives in the room, and no command
		// writes it.
		if MaterialKind(contentKind) == MaterialCanvas {
			return Material{}, fmt.Errorf("%w: a canvas's document is written by its room", materialdoc.ErrInvalid)
		}
		// Admitted before either write path (the collaboration command or the
		// SQL update below): a frozen account or an owner at its storage limit
		// makes the content view-only.
		if err := s.assertContentEditableTx(ctx, s.pool, contentOwner, p.UpdatedBy); err != nil {
			return Material{}, err
		}
		if err := materialdoc.ValidateKind(*p.Content, contentKind); err != nil {
			return Material{}, err
		}
		if p.ExpectedRevision != nil && (*p.ExpectedRevision < 1 || contentBaseRevision != *p.ExpectedRevision) {
			return Material{}, ErrConflict
		}
		handled, err := s.applyAuthoritativeContentCommand(
			ctx, id, p.UpdatedBy, currentContent, *p.Content, p.ExpectedRevision,
		)
		if err != nil {
			return Material{}, err
		}
		if handled {
			p.Content = nil
		}
	}
	if p.Content != nil {
		if contentKind == "flashcards" {
			cards, err := materialdoc.ExtractFlashcards(*p.Content)
			if err != nil {
				return Material{}, err
			}
			contentCardIDs = make([]string, len(cards))
			for i, card := range cards {
				contentCardIDs[i] = card.ID
			}
		}
		var metricsErr error
		contentMetrics, metricsErr = materialdoc.Metrics(*p.Content)
		if metricsErr != nil {
			return Material{}, metricsErr
		}
		if err := contentMetrics.LimitError(); err != nil {
			return Material{}, err
		}
		preview, err := materialdoc.Preview(contentKind, *p.Content)
		if err != nil {
			return Material{}, err
		}
		add("content", json.RawMessage(*p.Content))
		add("node_count", contentMetrics.NodeCount)
		add("max_depth", contentMetrics.MaxDepth)
		add("preview", preview)
	}
	if p.TopicID != nil {
		add("topic_id", *p.TopicID)
		var wsID string
		if err := s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id, '') FROM materials WHERE id=$1 AND trashed_at IS NULL`, id).Scan(&wsID); err != nil {
			if isNoRows(err) {
				return Material{}, ErrNotFound
			}
			return Material{}, err
		}
		if *p.TopicID != nil {
			var valid bool
			if err := s.pool.QueryRow(ctx, `SELECT EXISTS(
				SELECT 1 FROM topics WHERE id=$1 AND workspace_id=$2
			)`, **p.TopicID, wsID).Scan(&valid); err != nil {
				return Material{}, err
			}
			if !valid {
				return Material{}, ErrNotFound
			}
		}
		position, err := nextContentPosition(ctx, s.pool, wsID, *p.TopicID)
		if err != nil {
			return Material{}, err
		}
		add("position", position)
	}
	if p.ScopeTopics != nil {
		sc := *p.ScopeTopics
		if sc == nil {
			sc = []string{}
		}
		add("scope_topics", sc)
	}
	if p.ScopeFileNames != nil {
		sf := *p.ScopeFileNames
		if sf == nil {
			sf = []string{}
		}
		add("scope_file_names", sf)
	}
	if p.Privacy != nil {
		var workspaceID string
		if err := s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id,'')
			FROM materials WHERE id=$1 AND trashed_at IS NULL`, id).Scan(&workspaceID); err != nil {
			if isNoRows(err) {
				return Material{}, ErrNotFound
			}
			return Material{}, err
		}
		if workspaceID != "" {
			return Material{}, ErrForbidden
		}
		add("privacy", *p.Privacy)
	}
	if len(sets) == 0 && p.Tags == nil {
		return s.GetMaterial(ctx, id)
	}
	// Revision counts content versions only. Title, description, tag and font changes
	// update the "Last edited by" line without advancing the document.
	if p.Content != nil || p.Title != nil || p.Description != nil || p.Tags != nil || p.NoteFont != nil {
		add("updated_at", time.Now().UTC())
		if p.UpdatedBy != "" {
			add("updated_by", p.UpdatedBy)
		}
	}
	if p.Content != nil {
		sets = append(sets, "revision=revision+1", noteIndexDirtySQL)
	}
	args = append(args, id)
	where := fmt.Sprintf(" WHERE id=$%d AND trashed_at IS NULL", i)
	if p.Content != nil {
		args = append(args, contentBaseRevision)
		where += fmt.Sprintf(" AND revision=$%d", i+1)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Material{}, err
	}
	defer tx.Rollback(ctx)
	var ownerID string
	var workspaceID *string
	var kind MaterialKind
	if err := tx.QueryRow(ctx, `SELECT owner_user_id, workspace_id, kind
		FROM materials WHERE id=$1 AND trashed_at IS NULL`, id).Scan(&ownerID, &workspaceID, &kind); err != nil {
		if isNoRows(err) {
			return Material{}, ErrNotFound
		}
		return Material{}, err
	}
	// A shared canvas's editors pass the routes' AssertMaterialEditor, and its
	// name stays its creator's to change (canvasAdmin).
	if kind == MaterialCanvas && !canvasAdmin(ownerID, p.UpdatedBy) {
		return Material{}, ErrForbidden
	}
	if p.NoteFont != nil && kind != MaterialNote {
		return Material{}, fmt.Errorf("%w: only notes have a reading font", materialdoc.ErrInvalid)
	}
	if coverChange && !TakesCover(kind) {
		return Material{}, ErrCoverKind
	}
	// Removing the cover alone is a recovery action a frozen account keeps.
	clearsCoverOnly := p.ClearCover && len(sets) == 1
	if workspaceID != nil {
		// The payer (ownerID) is charged by size_bytes, so its row joins the
		// owner's and the actor's.
		lock := s.lockWorkspaceEditorMutationTx
		if clearsCoverOnly {
			lock = s.lockWorkspaceEditorRecoveryTx
		}
		if _, err := lock(ctx, tx, *workspaceID, p.UpdatedBy, ownerID); err != nil {
			return Material{}, err
		}
	} else {
		if err := s.lockAccountSessionsTx(ctx, tx, ownerID, p.UpdatedBy); err != nil {
			return Material{}, err
		}
	}
	var lockedOwnerID string
	var privacy Privacy
	var storedCover *cover.Cover
	if err := tx.QueryRow(ctx, `SELECT owner_user_id, privacy, cover
		FROM materials WHERE id=$1 AND trashed_at IS NULL FOR UPDATE`, id).Scan(&lockedOwnerID, &privacy, &storedCover); err != nil {
		if isNoRows(err) {
			return Material{}, ErrNotFound
		}
		return Material{}, err
	}
	if lockedOwnerID != ownerID {
		return Material{}, ErrConflict
	}
	// Nobody edits what a frozen account pays for (ownerID is the material's
	// payer). Standalone, a frozen owner keeps narrowing its privacy.
	narrowsOnly := p.Privacy != nil && len(sets) == 1 &&
		!(*p.Privacy == PrivacyPublic && privacy != PrivacyPublic) &&
		!(*p.Privacy == PrivacyLink && privacy == PrivacyPrivate)
	if !narrowsOnly && !clearsCoverOnly {
		if err := s.assertEditableTx(ctx, tx, ownerID, p.UpdatedBy); err != nil {
			return Material{}, HideOtherAccountLock(err, p.UpdatedBy)
		}
	}
	ct, err := tx.Exec(ctx, `UPDATE materials SET `+strings.Join(sets, ", ")+where, args...)
	if err != nil {
		return Material{}, err
	}
	if ct.RowsAffected() == 0 {
		var exists bool
		_ = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM materials WHERE id=$1 AND trashed_at IS NULL)`, id).Scan(&exists)
		if exists && p.Content != nil {
			return Material{}, ErrConflict
		}
		return Material{}, ErrNotFound
	}
	if coverChange {
		if err := syncCoverTx(ctx, tx, coverOwner{materialID: id}, storedCover, p.Cover); err != nil {
			return Material{}, err
		}
	}
	if p.Tags != nil {
		if err := syncEntityTags(ctx, tx, p.UpdatedBy, "material", id, *p.Tags); err != nil {
			return Material{}, err
		}
	}
	if p.Content != nil && contentKind == "flashcards" {
		if err := syncFlashcardCardsTx(ctx, tx, id, contentCardIDs); err != nil {
			return Material{}, err
		}
	}
	if p.Content != nil && (contentKind == "quiz" || contentKind == "flashcards") {
		if err := markParentNoteDirtyTx(ctx, tx, id); err != nil {
			return Material{}, err
		}
	}
	if p.Content != nil && contentKind == "note" {
		refs, err := materialdoc.ExtractMaterialRefs(*p.Content)
		if err != nil {
			return Material{}, err
		}
		if err := reconcileEmbeddedTx(ctx, tx, id, refs, p.UpdatedBy); err != nil {
			return Material{}, err
		}
	}
	if p.Content != nil {
		kept, err := materialdoc.EditorAssetIDs(*p.Content)
		if err != nil {
			return Material{}, err
		}
		if err := pruneMaterialAssetsTx(ctx, tx, id, kept); err != nil {
			return Material{}, err
		}
		// Whoever saves need not have written what is in it: only what every
		// editor manages is linked here.
		if err := linkContentFilmsTx(ctx, tx, id, "", *p.Content); err != nil {
			return Material{}, err
		}
	}
	if p.Content != nil && contentKind == "quiz" {
		// The pictures on its canvases are the quiz's own and fit a board (P8).
		pictures, err := materialdoc.CanvasPictureIDs(*p.Content)
		if err != nil {
			return Material{}, err
		}
		if err := checkCanvasPicturesTx(ctx, tx, pictures, func(asset EditorAsset) bool {
			return asset.MaterialID == id
		}); err != nil {
			return Material{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return Material{}, err
	}
	return s.GetMaterial(ctx, id)
}

const materialTagsSQL = `COALESCE((SELECT jsonb_agg(jsonb_build_object('id', t.id, 'value', t.name) ORDER BY t.name)
				FROM entity_tags et JOIN tags t ON t.id=et.tag_id WHERE et.material_id=m.id), '[]'::jsonb)`

// MaterialMeta is what a material's page shows under its title (Epo
// 2026-12-08): its description, tags by name and the name of whoever last edited it
// (nil once that account is gone).
func (s *Store) MaterialMeta(ctx context.Context, id string) ([]Tag, *string, string, error) {
	var description string
	var tags []Tag
	var editor *string
	err := s.pool.QueryRow(ctx, `SELECT
			`+materialTagsSQL+`,
			(SELECT u.name FROM users u WHERE u.id=m.updated_by), m.description
		FROM materials m WHERE m.id=$1`, id).Scan(&tags, &editor, &description)
	if isNoRows(err) {
		return nil, nil, "", ErrNotFound
	}
	return tags, editor, description, err
}

// MaterialWorkspaceID returns the owning workspace id of a material (for
// ownership checks on get/update/delete).
func (s *Store) MaterialWorkspaceID(ctx context.Context, id string) (string, error) {
	var wsID string
	err := s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id,'') FROM materials WHERE id=$1 AND trashed_at IS NULL`, id).Scan(&wsID)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return wsID, err
}

// ListMaterialRefs lists the workspace's top-level materials userID may see:
// hidden ones only for its owners and editors.
func (s *Store) ListMaterialRefs(ctx context.Context, userID, wsID string) ([]MaterialRef, error) {
	out := []MaterialRef{}
	rows, err := s.pool.Query(ctx, workspaceMaterialAccess+`SELECT
		m.id, m.kind, m.title, m.topic_id, m.position, m.created_at, m.size_bytes,
		m.node_count, m.max_depth, m.provenance, m.hidden
		`+visibleWorkspaceMaterials+`
		ORDER BY m.position, m.created_at DESC`, wsID, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var r MaterialRef
		var provenance []byte
		if err := rows.Scan(
			&r.ID,
			&r.Kind,
			&r.Title,
			&r.TopicID,
			&r.Position,
			&r.CreatedAt,
			&r.SizeBytes,
			&r.NodeCount,
			&r.MaxDepth,
			&provenance,
			&r.Hidden,
		); err != nil {
			return nil, err
		}
		if r.Provenance, err = decodeProvenance(provenance); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

/* --------------------------------------------------------- quizzes/attempts */

// quizFromMaterial derives the legacy typed Quiz API view from canonical
// quiz_question descendants; everything else maps straight off the material.
// quizFromMaterial builds the quiz view, including a standalone quiz's signed
// share link.
func (s *Store) quizFromMaterial(mt Material) (Quiz, error) {
	questions, timeLimit, err := materialdoc.ExtractQuiz(mt.Content)
	if err != nil {
		return Quiz{}, err
	}
	if len(questions) == 0 {
		questions = json.RawMessage("[]")
	}
	topics := mt.ScopeTopics
	if topics == nil {
		topics = []string{}
	}
	return Quiz{
		Graded:   mt.AssignmentID != "",
		Revision: mt.Revision,
		ID:       mt.ID, Name: mt.Title, WorkspaceID: mt.WorkspaceID, WorkspaceName: mt.WorkspaceName,
		Topics: topics, ScopeFileNames: mt.ScopeFileNames, Questions: questions, CreatedAt: mt.CreatedAt,
		Privacy: mt.Privacy, TimeLimitMin: timeLimit, Provenance: mt.Provenance, ParentMaterialID: mt.ParentMaterialID, Cover: mt.Cover,
		SharePath: materialSharePath(s.shareLinkSecret, string(mt.Kind), mt.ID, mt.WorkspaceID, mt.ParentMaterialID),
		OnlyYou:   mt.PracticeWorkspaceID != "",
		IsOwner:   mt.IsOwner, CanEdit: mt.Capabilities.CanEdit, CanEditContent: mt.Capabilities.CanEditContent,
	}, nil
}

func (s *Store) GetQuiz(ctx context.Context, id string) (Quiz, error) {
	mt, err := s.GetMaterial(ctx, id)
	if err != nil {
		return Quiz{}, err
	}
	if mt.Kind != "quiz" {
		return Quiz{}, ErrNotFound
	}
	return s.quizFromMaterial(mt)
}

func (s *Store) CreateQuiz(ctx context.Context, q Quiz) (Quiz, error) {
	content, err := materialdoc.QuizDocument(q.Questions, q.TimeLimitMin)
	if err != nil {
		return Quiz{}, err
	}
	mt, err := s.CreateMaterial(ctx, Material{
		ID: q.ID, CreatedBy: q.UserID, WorkspaceID: q.WorkspaceID, WorkspaceName: q.WorkspaceName, Kind: "quiz",
		Title: q.Name, Content: content, ScopeTopics: q.Topics, ScopeFileNames: q.ScopeFileNames, Privacy: q.Privacy,
		Hidden: q.Hidden,
	})
	if err != nil {
		return Quiz{}, err
	}
	created, err := s.quizFromMaterial(mt)
	if err != nil {
		return Quiz{}, err
	}
	role, err := s.MaterialEffectiveRole(ctx, q.UserID, mt.ID)
	if err != nil {
		return Quiz{}, err
	}
	created.IsOwner = role == RoleOwner
	created.CanEdit, created.CanEditContent = true, true
	return created, nil
}

func (s *Store) UpdateQuizMetadata(ctx context.Context, id string, p QuizMetadataPatch) (Quiz, error) {
	mt, err := s.GetMaterial(ctx, id)
	if err != nil {
		return Quiz{}, err
	}
	if mt.Kind != "quiz" {
		return Quiz{}, ErrNotFound
	}
	topics := p.Topics
	if topics != nil && *topics == nil {
		empty := []string{}
		topics = &empty
	}
	if _, err := s.UpdateMaterial(ctx, id, MaterialPatch{
		Title: p.Name, ScopeTopics: topics, Cover: p.Cover, ClearCover: p.ClearCover, UpdatedBy: p.UpdatedBy,
	}); err != nil {
		return Quiz{}, err
	}
	return s.GetQuiz(ctx, id)
}

// attemptCols and attemptDest read one attempt row (a, m and w aliased).
const attemptCols = `a.id, a.material_id, m.workspace_id, w.icon_id, a.kind, a.quiz_name, a.workspace_name, a.topics, a.correct, a.total, a.pct, a.started_at, a.taken_at`

func attemptDest(a *Attempt) []any {
	return []any{&a.ID, &a.MaterialID, &a.WorkspaceID, &a.IconID, &a.Kind, &a.QuizName, &a.WorkspaceName, &a.Topics, &a.Correct, &a.Total, &a.Pct, &a.StartedAt, &a.TakenAt}
}

// startedBefore keeps a browser-sent start time only when it is not after
// now, the attempt's end.
func startedBefore(started *time.Time, now time.Time) *time.Time {
	if started == nil || started.After(now) {
		return nil
	}
	t := started.UTC()
	return &t
}

// QuizCheck is one question checked in a quiz attempt, graded by the caller.
type QuizCheck struct {
	// AttemptID is the attempt the browser continues; an empty or unknown id
	// (another user's, another quiz's, or one since deleted) starts a new
	// attempt, begun at StartedAt.
	AttemptID string
	StartedAt *time.Time
	// Answers are the question's answers by part id; Question is its graded copy.
	Answers  map[string]any
	Question map[string]any
	// Remarked, on a check again of a question with parts left Not marked: the
	// parts marked this time, the only ones to log.
	Remarked map[string]bool
	// KeySeen: the learner showed this question's answer before checking it
	// (Epo 2026-12-17). The check logs as key seen and leaves the review
	// schedule unrated.
	KeySeen bool
	// Order is the quiz's question ids, which order the attempt's snapshot,
	// and Marks each one's marks now: unchecked questions score 0 of them.
	Order []string
	Marks map[string]float64
	// Drawings are the boards a check sent, with their images and pictures
	// already in the bucket, kept with the attempt and charged to the learner
	// (Epo 2026-11-06). A quick check keeps none.
	Drawings map[string]QuizDrawing
}

// QuizDrawing is one drawing part's board and stored objects for a check.
type QuizDrawing struct {
	Board    boardjson.Board
	Image    *DrawingObject
	Pictures []DrawingPicture
}

// ErrQuestionChecked refuses a second check of a question in one attempt: it
// would rate the question twice.
var ErrQuestionChecked = errors.New("the question is already checked in this attempt")

// CheckQuizQuestion adds one checked question to the user's attempt at the
// quiz, creating the attempt with its first check, logs its graded parts as
// answer events, and for a workspace quiz rates the question and marks the
// quiz done. An attempt is never closed: one left partway counts with its
// unchecked questions at 0. A quiz embedded in a
// note is a quick check: the question comes back in an attempt without an id
// and nothing is stored.
func (s *Store) CheckQuizQuestion(ctx context.Context, userID, materialID string, c QuizCheck, now time.Time) (AttemptDetail, error) {
	q, err := s.GetQuiz(ctx, materialID)
	if err != nil {
		return AttemptDetail{}, err
	}
	mt, err := s.GetMaterial(ctx, materialID)
	if err != nil {
		return AttemptDetail{}, err
	}
	now = now.UTC()
	id, _ := c.Question["id"].(string)
	answers := c.Answers
	snapshot := []map[string]any{c.Question}
	started := startedBefore(c.StartedAt, now)
	if mt.ParentMaterialID != "" {
		return quizAttemptDetail(Attempt{Kind: "quiz", Topics: []string{}, StartedAt: started, TakenAt: now}, answers, snapshot, c)
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return AttemptDetail{}, err
	}
	defer tx.Rollback(ctx)
	if err := lockWorkspaceKeyShareTx(ctx, tx, mt.StudyWorkspaceID()); err != nil {
		return AttemptDetail{}, err
	}
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return AttemptDetail{}, err
	}
	// One user's checks of one quiz serialize, so an attempt's checks made at
	// once see each other.
	if err := lockRating(ctx, tx, userID, mt.ID); err != nil {
		return AttemptDetail{}, err
	}
	a := Attempt{
		ID: uid("at"), MaterialID: &mt.ID, WorkspaceID: &mt.WorkspaceID, Kind: "quiz",
		QuizName: q.Name, WorkspaceName: q.WorkspaceName, Topics: q.Topics, StartedAt: started, TakenAt: now,
	}
	if a.Topics == nil {
		a.Topics = []string{}
	}
	var rawAnswers, rawQuestions []byte
	err = tx.QueryRow(ctx, `SELECT started_at, answers, questions FROM attempts
		WHERE id=$1 AND user_id=$2 AND material_id=$3 AND kind='quiz' FOR UPDATE`,
		c.AttemptID, userID, mt.ID).Scan(&a.StartedAt, &rawAnswers, &rawQuestions)
	exists := err == nil
	if err != nil && !isNoRows(err) {
		return AttemptDetail{}, err
	}
	if exists {
		a.ID = c.AttemptID
		var stored []map[string]any
		if err := json.Unmarshal(rawQuestions, &stored); err != nil {
			return AttemptDetail{}, err
		}
		for i, sq := range stored {
			if sq["id"] != id {
				continue
			}
			// Checked already, unless a part of it was left Not marked.
			if !questionWaiting(sq) {
				return AttemptDetail{}, ErrQuestionChecked
			}
			stored = append(stored[:i], stored[i+1:]...)
			break
		}
		merged := map[string]any{}
		if err := json.Unmarshal(rawAnswers, &merged); err != nil {
			return AttemptDetail{}, err
		}
		for part, answer := range answers {
			merged[part] = answer
		}
		answers = merged
		snapshot = orderQuestions(append(stored, c.Question), c.Order)
	}
	d, err := quizAttemptDetail(a, answers, snapshot, c)
	if err != nil {
		return AttemptDetail{}, err
	}
	if exists {
		_, err = tx.Exec(ctx, `UPDATE attempts SET correct=$2, total=$3, pct=$4, taken_at=$5, answers=$6, questions=$7 WHERE id=$1`,
			d.ID, d.Correct, d.Total, d.Pct, d.TakenAt, []byte(d.Answers), []byte(d.Questions))
	} else {
		_, err = tx.Exec(ctx, `INSERT INTO attempts (id, material_id, workspace_id, user_id, quiz_name, workspace_name, topics, correct, total, pct, started_at, taken_at, answers, questions)
			VALUES ($1,$2,NULLIF($3,''),$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`, d.ID, d.MaterialID, mt.StudyWorkspaceID(), userID, d.QuizName, d.WorkspaceName, d.Topics, d.Correct, d.Total, d.Pct, d.StartedAt, d.TakenAt, []byte(d.Answers), []byte(d.Questions))
	}
	if err != nil {
		return AttemptDetail{}, err
	}
	if len(c.Drawings) > 0 {
		if d, err = keepQuizDrawingsTx(ctx, s, tx, userID, d, answers, c.Drawings); err != nil {
			return AttemptDetail{}, err
		}
	}
	// Before the rating, which would count as the key seen.
	if err := logAnswerPartsTx(ctx, tx, userID, mt, c.Question, c.Answers, answerSourceQuiz, d.ID, now, c.Remarked, c.KeySeen); err != nil {
		return AttemptDetail{}, err
	}
	if err := rateQuestionTx(ctx, tx, userID, mt, c.Question, c.Answers, now, c.KeySeen); err != nil {
		return AttemptDetail{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return AttemptDetail{}, err
	}
	return d, nil
}

// quizAttemptDetail scores a quiz attempt out of the quiz's marks. A checked
// question counts with the marks it was checked against, so an edit to its
// marks since, or its removal, never takes the score past its total;
// unchecked questions count with their marks now and score 0.
func quizAttemptDetail(a Attempt, answers map[string]any, snapshot []map[string]any, c QuizCheck) (AttemptDetail, error) {
	a.Correct, a.Total = 0, 0
	checked := map[string]bool{}
	for _, q := range snapshot {
		id, _ := q["id"].(string)
		checked[id] = true
		awarded, marks := questionMarks(q)
		a.Correct += awarded
		a.Total += marks
	}
	for _, id := range c.Order {
		if !checked[id] {
			a.Total += c.Marks[id]
		}
	}
	if a.Total > 0 {
		a.Pct = int(a.Correct / a.Total * 100.0)
	}
	rawAnswers, err := json.Marshal(answers)
	if err != nil {
		return AttemptDetail{}, err
	}
	rawQuestions, err := json.Marshal(snapshot)
	if err != nil {
		return AttemptDetail{}, err
	}
	return AttemptDetail{Attempt: a, Answers: rawAnswers, Questions: rawQuestions}, nil
}

// questionMarks sums a graded question's awarded and available marks.
func questionMarks(q map[string]any) (awarded, marks float64) {
	parts, _ := q["parts"].([]any)
	for _, raw := range parts {
		p, _ := raw.(map[string]any)
		a, _ := p["awarded"].(float64)
		m, _ := p["marks"].(float64)
		awarded, marks = awarded+a, marks+m
	}
	return awarded, marks
}

// orderQuestions sorts an attempt's checked questions into the quiz's order,
// questions no longer in the quiz last.
func orderQuestions(qs []map[string]any, order []string) []map[string]any {
	index := make(map[string]int, len(order))
	for i, id := range order {
		index[id] = i
	}
	pos := func(q map[string]any) int {
		id, _ := q["id"].(string)
		if i, ok := index[id]; ok {
			return i
		}
		return len(order)
	}
	sort.SliceStable(qs, func(i, j int) bool { return pos(qs[i]) < pos(qs[j]) })
	return qs
}

// QuizCheckedQuestion returns the question as the user's attempt at the quiz holds
// it, with the attempt's answers, or nil if it holds none; a repeated check is
// refused on this before it is graded, and CheckQuizQuestion refuses it again under
// its lock.
func (s *Store) QuizCheckedQuestion(ctx context.Context, userID, materialID, attemptID, questionID string) (map[string]any, map[string]any, error) {
	var rawAnswers, rawQuestions []byte
	err := s.pool.QueryRow(ctx, `SELECT answers, questions FROM attempts
		WHERE id=$1 AND user_id=$2 AND material_id=$3 AND kind='quiz'`,
		attemptID, userID, materialID).Scan(&rawAnswers, &rawQuestions)
	if isNoRows(err) {
		return nil, nil, nil
	}
	if err != nil {
		return nil, nil, err
	}
	var stored []map[string]any
	if err := json.Unmarshal(rawQuestions, &stored); err != nil {
		return nil, nil, err
	}
	for _, q := range stored {
		if q["id"] == questionID {
			answers := map[string]any{}
			if err := json.Unmarshal(rawAnswers, &answers); err != nil {
				return nil, nil, err
			}
			return q, answers, nil
		}
	}
	return nil, nil, nil
}

// GetAttempt returns a single attempt with its per-question breakdown, scoped to
// the owner via the attempts.user_id column recorded at submit time.
func (s *Store) GetAttempt(ctx context.Context, id, userID string) (AttemptDetail, error) {
	var d AttemptDetail
	err := s.pool.QueryRow(ctx, `SELECT `+attemptCols+`, a.answers, a.questions
		FROM attempts a LEFT JOIN materials m ON m.id=a.material_id LEFT JOIN workspaces w ON w.id=m.workspace_id
		WHERE a.id=$1 AND a.user_id=$2 AND a.kind <> 'assignment'`, id, userID).
		Scan(append(attemptDest(&d.Attempt), &d.Answers, &d.Questions)...)
	if isNoRows(err) {
		return d, ErrNotFound
	}
	if err != nil {
		return d, err
	}
	if d.Topics == nil {
		d.Topics = []string{}
	}
	if d.Kind == "flashcards" && d.MaterialID != nil {
		var prev PreviousAttempt
		err = s.pool.QueryRow(ctx, `SELECT correct, total, taken_at FROM attempts
			WHERE user_id=$1 AND material_id=$2 AND taken_at < $3 ORDER BY taken_at DESC LIMIT 1`,
			userID, *d.MaterialID, d.TakenAt).Scan(&prev.Correct, &prev.Total, &prev.TakenAt)
		if isNoRows(err) {
			return d, nil
		}
		d.Previous = &prev
	}
	return d, err
}

/* -------------------------------------------------------------- flashcards */

// flashcardSetStatsExpr counts a set's cards (m is the aliased materials row).
const flashcardSetStatsExpr = `
	(SELECT count(*) FROM flashcard_cards fc WHERE fc.material_id=m.id)`

// flashcardSetCols is the column list scanFlashcardSetRow reads.
const flashcardSetCols = `m.id, m.title, COALESCE(m.workspace_id,''), m.workspace_name, m.color, m.privacy,` +
	flashcardSetStatsExpr + `, m.provenance, m.revision, COALESCE(m.parent_material_id,''), m.cover`

// scanFlashcardSetRow reads flashcardSetCols.
func scanFlashcardSetRow(row pgx.Row) (FlashcardSet, error) {
	var d FlashcardSet
	var provenance []byte
	err := row.Scan(&d.ID, &d.Name, &d.WorkspaceID, &d.WorkspaceName, &d.Color,
		&d.Privacy, &d.CardCount, &provenance, &d.Revision, &d.ParentMaterialID, &d.Cover)
	if err == nil {
		d.Provenance, err = decodeProvenance(provenance)
	}
	return d, err
}

func (s *Store) GetFlashcardSet(ctx context.Context, id string) (FlashcardSet, error) {
	d, err := scanFlashcardSetRow(s.pool.QueryRow(ctx, `SELECT `+flashcardSetCols+`
		FROM materials m WHERE m.id=$1 AND m.kind='flashcards' AND m.trashed_at IS NULL`, id))
	if isNoRows(err) {
		return d, ErrNotFound
	}
	d.SharePath = materialSharePath(s.shareLinkSecret, "flashcards", d.ID, d.WorkspaceID, d.ParentMaterialID)
	return d, err
}

// CreateFlashcardSet persists a canonical flashcards document with one blank authored
// card, matching the frontend constructor. An omitted workspace id creates a
// truly standalone flashcardSet owned directly by the user.
func (s *Store) CreateFlashcardSet(ctx context.Context, userID, name string, color UserColor, wsID string) (FlashcardSet, error) {
	return s.CreateFlashcardSetWithCards(ctx, userID, name, color, wsID, nil, "", nil, nil)
}

// CreateFlashcardSetWithCards persists the complete authored flashcardSet in one material
// creation transaction. This is important for generated flashcardSets: card additions
// are normal material edits and intentionally do not pass through the creation
// quota gate.
//
// userID is the author, not necessarily the workspace owner. This lookup must
// not filter on ownership: doing so made flashcardSets the only material kind an editor
// could not create in someone else's workspace, and CreateMaterial below
// already resolves the owner and gates their quota. Callers are responsible for
// the workspace role check, as they are for every other material kind.
func (s *Store) CreateFlashcardSetWithCards(
	ctx context.Context,
	userID, name string,
	color UserColor,
	wsID string,
	cardValues [][2]string,
	id string,
	scopeTopics, scopeFileNames []string,
) (FlashcardSet, error) {
	var wsName string
	if wsID != "" {
		err := s.pool.QueryRow(ctx, `SELECT name FROM workspaces WHERE id=$1`, wsID).Scan(&wsName)
		if isNoRows(err) {
			return FlashcardSet{}, ErrNotFound
		}
		if err != nil {
			return FlashcardSet{}, err
		}
	}
	if name == "" {
		var locale string
		if userID != "" {
			_ = s.pool.QueryRow(ctx, `SELECT locale FROM users WHERE id=$1`, userID).Scan(&locale)
		}
		name = copytext.T(locale, copytext.NewFlashcards)
	}
	cards := make([]materialdoc.Card, len(cardValues))
	for i, card := range cardValues {
		cards[i] = materialdoc.Card{
			ID:    uid("c"),
			Front: card[0],
			Back:  card[1],
		}
	}
	content, err := materialdoc.FlashcardsDocument(cards)
	if err != nil {
		return FlashcardSet{}, err
	}
	mt, err := s.CreateMaterial(ctx, Material{
		ID: id, CreatedBy: userID, WorkspaceID: wsID, WorkspaceName: wsName, Kind: "flashcards",
		Title: name, Content: content, Color: color,
		ScopeTopics: scopeTopics, ScopeFileNames: scopeFileNames,
	})
	if err != nil {
		return FlashcardSet{}, err
	}
	created, err := s.GetFlashcardSet(ctx, mt.ID)
	if err != nil {
		return FlashcardSet{}, err
	}
	role, err := s.MaterialEffectiveRole(ctx, userID, mt.ID)
	if err != nil {
		return FlashcardSet{}, err
	}
	created.IsOwner = role == RoleOwner
	created.CanEdit, created.CanEditContent = true, true
	return created, nil
}

func (s *Store) ListCards(ctx context.Context, flashcardSetID string) ([]Flashcard, error) {
	mt, err := s.GetMaterial(ctx, flashcardSetID)
	if err != nil {
		return nil, err
	}
	cards, err := materialdoc.ExtractFlashcards(mt.Content)
	if err != nil {
		return nil, err
	}
	out := make([]Flashcard, 0, len(cards))
	for _, c := range cards {
		out = append(out, Flashcard{ID: c.ID, MaterialID: flashcardSetID, Revision: mt.Revision, Front: c.Front, Back: c.Back,
			Image: c.Image, Film: c.Film, BackImage: c.BackImage, BackFilm: c.BackFilm})
	}
	return out, nil
}

// syncFlashcardCardsTx keeps the card -> set lookup aligned with the
// authored card ids.
func syncFlashcardCardsTx(ctx context.Context, tx pgx.Tx, materialID string, cardIDs []string) error {
	if _, err := tx.Exec(ctx,
		`DELETE FROM flashcard_cards WHERE material_id=$1 AND NOT (card_id = ANY($2))`,
		materialID, cardIDs); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO flashcard_cards (card_id, material_id)
		SELECT unnest($2::text[]), $1 ON CONFLICT (card_id) DO NOTHING`, materialID, cardIDs)
	return err
}

/* ---------------------------------------------------------------- schedule */

func (s *Store) ListLabels(ctx context.Context, userID string) ([]Label, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, name, color FROM labels WHERE user_id=$1 ORDER BY name`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Label{}
	for rows.Next() {
		var l Label
		if err := rows.Scan(&l.ID, &l.Name, &l.Color); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

// Schedule rows are owned outright by one user and have no share model, so the
// owner id is part of every mutation's WHERE clause rather than a separate
// access lookup.
func (s *Store) UpdateLabel(ctx context.Context, userID, id string, p LabelPatch) (Label, error) {
	var color *string
	if p.Color != nil {
		c := string(*p.Color)
		color = &c
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Label{}, err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return Label{}, err
	}
	var l Label
	err = tx.QueryRow(ctx, `UPDATE labels SET name=COALESCE($3,name), color=COALESCE($4,color)
		WHERE id=$1 AND user_id=$2 RETURNING id, name, color`,
		id, userID, p.Name, color).Scan(&l.ID, &l.Name, &l.Color)
	if isNoRows(err) {
		return Label{}, ErrNotFound
	}
	if err != nil {
		return Label{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Label{}, err
	}
	return l, nil
}

// Deleting a label cascades its event links away, so events keep only the
// labels they still reference.
func (s *Store) DeleteLabel(ctx context.Context, userID, id string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM labels WHERE id=$1 AND user_id=$2`, id, userID)
	if err != nil {
		return err
	}
	// A missing id and someone else's answer alike.
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}

// Label membership is a join table, so the API's flat labelIds array is
// aggregated on read. Only labels the row still references survive, because a
// deleted label cascades its links away instead of leaving a dead id behind.
const eventCols = `e.id, e.title, e.start_at, e.end_at,
	COALESCE((SELECT array_agg(el.label_id ORDER BY el.label_id)
		FROM event_labels el WHERE el.event_id=e.id), '{}'),
	e.location, e.note`

func scanEvent(row pgx.Row) (Event, error) {
	var e Event
	err := row.Scan(&e.ID, &e.Title, &e.Start, &e.End, &e.LabelIDs, &e.Location, &e.Note)
	if e.LabelIDs == nil {
		e.LabelIDs = []string{}
	}
	return e, err
}

func (s *Store) ListEvents(ctx context.Context, userID string) ([]Event, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+eventCols+`
		FROM events e WHERE e.user_id=$1 ORDER BY e.start_at`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Event{}
	for rows.Next() {
		e, err := scanEvent(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// syncEventLabelsTx reconciles an event's label links to exactly labelIDs. Ids
// the user does not own are silently dropped rather than erroring: the join
// insert would otherwise let a caller probe for other users' label ids.
func syncEventLabelsTx(ctx context.Context, tx pgx.Tx, userID, eventID string, labelIDs []string) error {
	if _, err := tx.Exec(ctx, `DELETE FROM event_labels
		WHERE event_id=$1 AND NOT (label_id = ANY($2))`, eventID, labelIDs); err != nil {
		return err
	}
	if len(labelIDs) == 0 {
		return nil
	}
	_, err := tx.Exec(ctx, `INSERT INTO event_labels (event_id, label_id)
		SELECT $1, l.id FROM labels l
		WHERE l.id = ANY($2) AND l.user_id=$3
		ON CONFLICT DO NOTHING`, eventID, labelIDs, userID)
	return err
}

func (s *Store) CreateEvent(ctx context.Context, userID string, e Event) (Event, error) {
	e.ID = uid("ev")
	if e.LabelIDs == nil {
		e.LabelIDs = []string{}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Event{}, err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return Event{}, err
	}
	if err := assertEventRoomTx(ctx, tx, userID); err != nil {
		return Event{}, err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO events (id, user_id, title, start_at, end_at, location, note)
		VALUES ($1,$2,$3,$4,$5,$6,$7)`, e.ID, userID, e.Title, e.Start, e.End, e.Location, e.Note); err != nil {
		return Event{}, err
	}
	if err := syncEventLabelsTx(ctx, tx, userID, e.ID, e.LabelIDs); err != nil {
		return Event{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Event{}, err
	}
	return scanEvent(s.pool.QueryRow(ctx, `SELECT `+eventCols+` FROM events e WHERE e.id=$1`, e.ID))
}

func (s *Store) UpdateEvent(ctx context.Context, userID, id string, p EventPatch) (Event, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Event{}, err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return Event{}, err
	}
	var ownerID string
	err = tx.QueryRow(ctx, `UPDATE events SET
		title=COALESCE($3,title), start_at=COALESCE($4,start_at), end_at=COALESCE($5,end_at),
		location=COALESCE($6,location), note=COALESCE($7,note)
		WHERE id=$1 AND user_id=$2 RETURNING user_id`,
		id, userID, p.Title, p.Start, p.End, p.Location, p.Note).Scan(&ownerID)
	if isNoRows(err) {
		return Event{}, ErrNotFound
	}
	if err != nil {
		return Event{}, err
	}
	if p.LabelIDs != nil {
		if err := syncEventLabelsTx(ctx, tx, ownerID, id, *p.LabelIDs); err != nil {
			return Event{}, err
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return Event{}, err
	}
	return scanEvent(s.pool.QueryRow(ctx, `SELECT `+eventCols+` FROM events e WHERE e.id=$1`, id))
}

func (s *Store) DeleteEvent(ctx context.Context, userID, id string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM events WHERE id=$1 AND user_id=$2`, id, userID)
	if err != nil {
		return err
	}
	// A missing id and someone else's answer alike.
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}

/* ------------------------------------------------------------------- tasks */

// ListTasks hides tasks completed before today (day-end cleanup behaviour).
func (s *Store) ListTasks(ctx context.Context, userID string) ([]Task, error) {
	rows, err := s.pool.Query(ctx, `SELECT id, title, meta, done, due_date FROM tasks
		WHERE user_id=$1 AND NOT (done AND due_date < date_trunc('day', now())) ORDER BY due_date`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Task{}
	for rows.Next() {
		var t Task
		if err := rows.Scan(&t.ID, &t.Title, &t.Meta, &t.Done, &t.DueDate); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) UpdateTask(ctx context.Context, userID, id string, p TaskPatch) (Task, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return Task{}, err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return Task{}, err
	}
	var t Task
	err = tx.QueryRow(ctx, `UPDATE tasks SET title=COALESCE($3,title), meta=COALESCE($4,meta), done=COALESCE($5,done)
		WHERE id=$1 AND user_id=$2 RETURNING id, title, meta, done, due_date`,
		id, userID, p.Title, p.Meta, p.Done).Scan(&t.ID, &t.Title, &t.Meta, &t.Done, &t.DueDate)
	if isNoRows(err) {
		return Task{}, ErrNotFound
	}
	if err != nil {
		return Task{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return Task{}, err
	}
	return t, nil
}

func (s *Store) DeleteTask(ctx context.Context, userID, id string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM tasks WHERE id=$1 AND user_id=$2`, id, userID)
	if err != nil {
		return err
	}
	// A missing id and someone else's answer alike.
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return tx.Commit(ctx)
}

func nullStr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}
