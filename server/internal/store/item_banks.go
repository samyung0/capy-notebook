package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// Item banks (Epo 2026-11-14, todo-graded-quizzes.md; reworked 2026-12-03,
// todo-question-banks.md): questions in the shared question format with
// free-text tags, kept for reuse. Banks belong to people, as Canvas's do:
// every account has one default bank (My bank, no stored name, never renamed
// or deleted) and makes and deletes others. A workspace reaches a bank only
// through a share, which admits its owner and editor members as viewers or
// editors; a link bank admits whoever redeemed its signed link as a viewer,
// and a public one every signed-in account, which finds it on Explore.
// Anyone else is answered not found. A question comes in as a copy and goes
// out as a copy, so a bank edit never reaches a quiz. Its images and drawn
// samples are copies too, charged to whoever put them there (uploader pays).

// The banks an account owns and the questions a bank holds are capped by plan
// (planlimits.Limits.ItemBanks and BankQuestions, the bank owner's plan).
const (
	// ItemBankSharesPerBank bounds the workspaces one bank is shared with.
	ItemBankSharesPerBank = 20
	// BankCopyMaxBytes bounds the stored question JSON one copy, move or
	// duplicate moves in its one transaction: 2,000 questions of 32 KiB each,
	// where a question with a long passage runs to about 10 KiB. A bigger
	// copy goes in parts (pick fewer questions).
	BankCopyMaxBytes = 64 << 20
	// bankCopyBatchBytes is how much stored question JSON a copy reads at a
	// time; each read question is decoded one at a time, so a copy holds about
	// this much (or one question past it) whatever its size.
	bankCopyBatchBytes = 1 << 20
)

var (
	ErrTooManyBankQuestions  = errors.New("this bank holds the most questions it can")
	ErrTooManyItemBanks      = errors.New("this account holds the most banks it can")
	ErrTooManyItemBankShares = errors.New("this bank is shared with the most workspaces it can")
	// ErrBankCopyTooLarge: the picked questions hold more than BankCopyMaxBytes.
	ErrBankCopyTooLarge = errors.New("these questions are too large to copy at once; copy fewer at a time")
	// ErrDefaultItemBank: My bank keeps its name and cannot be deleted.
	ErrDefaultItemBank = errors.New("the default bank cannot be renamed or deleted")
	// ErrSameItemBank: a copy or move names its source as its target.
	ErrSameItemBank = errors.New("pick another bank to copy into")
	// ErrBankQuestionAssets: saving the question left a part with nothing in
	// it, because its only figure could not be copied; or a move would lose an
	// image or film it could not copy. A copy's is EmptiedQuestionsError.
	ErrBankQuestionAssets = errors.New("an image or film of this question could not be copied")
	ErrBankTagComma       = errors.New("a tag holds no comma")
	// ErrTooManyBankQuestionIDs: a read by id names more than BankQuestionIDsMax.
	ErrTooManyBankQuestionIDs = errors.New("name at most 150 questions at a time")
	ErrTooManyBankTags        = errors.New("too many tags")
)

// ItemBankRole is what the caller may do with a bank: its owner manages it
// (name, sharing, deletion), an editor changes its questions, a viewer reads
// and copies them.
type ItemBankRole string

const (
	BankOwner  ItemBankRole = "owner"
	BankEditor ItemBankRole = "editor"
	BankViewer ItemBankRole = "viewer"
)

func (ItemBankRole) Schema(r huma.Registry) *huma.Schema {
	return enumRef(r, "ItemBankRole", "owner", "editor", "viewer")
}

func bankRank(role ItemBankRole) int {
	switch role {
	case BankOwner:
		return 3
	case BankEditor:
		return 2
	case BankViewer:
		return 1
	}
	return 0
}

// ItemBankShareRole is what a workspace share admits its staff to.
type ItemBankShareRole string

func (ItemBankShareRole) Schema(r huma.Registry) *huma.Schema {
	return enumRef(r, "ItemBankShareRole", "viewer", "editor")
}

// ItemBankPrivacy is private (its owner and the workspaces it is shared with),
// link (also whoever redeemed its signed link) or public (also every
// signed-in account, listed on Explore; its link keeps working).
type ItemBankPrivacy string

const (
	BankPrivate ItemBankPrivacy = "private"
	BankLink    ItemBankPrivacy = "link"
	BankPublic  ItemBankPrivacy = "public"
)

func (ItemBankPrivacy) Schema(r huma.Registry) *huma.Schema {
	return enumRef(r, "ItemBankPrivacy", "private", "link", "public")
}

// ItemBank is one bank the caller reaches.
type ItemBank struct {
	ID          string          `json:"id"`
	Name        string          `json:"name" doc:"Empty for the default bank, which the app calls My bank"`
	Description string          `json:"description"`
	IsDefault   bool            `json:"isDefault"`
	Role        ItemBankRole    `json:"role"`
	Privacy     ItemBankPrivacy `json:"privacy"`
	Count       int             `json:"count" doc:"Questions in it"`
	Cover       *cover.Cover    `json:"cover,omitempty" doc:"The card's cover art; absent means none"`
	Owner       ExploreAuthor   `json:"owner" doc:"Its owner; the id finds their other public banks on Explore"`
	UpdatedAt   time.Time       `json:"updatedAt" doc:"When it or one of its questions last changed"`
	// PublicOnly: the caller reaches it only because it is public, with no
	// ownership, share or redeemed link, so their bank list leaves it out.
	PublicOnly bool `json:"publicOnly" doc:"The caller reaches it only because it is public, as from Explore; their bank list leaves it out"`
	// SharePath and Shares are filled for its owner only.
	SharePath string          `json:"sharePath,omitempty" doc:"Its signed link, /open/{token}, while privacy is link or public; its owner only"`
	Shares    []ItemBankShare `json:"shares" nullable:"false" doc:"The workspaces it is shared with; its owner only"`
	// WorkspaceRole is what the workspace asked about may do with it (a
	// workspace's bank list only).
	WorkspaceRole ItemBankShareRole `json:"workspaceRole,omitempty"`
	// Dropped is what a duplicate left out and Copies its copies' ids, newest
	// first (DuplicateItemBank); routes answer them on their own output.
	Dropped []DroppedAsset `json:"-"`
	Copies  []string       `json:"-"`
	// Thumbnails are its film copies' (BankCopied).
	Thumbnails []ThumbnailCopy `json:"-"`
}

// BankCopied is what a bank copy leaves its route: the images and films it
// left out, to answer, and its film copies' thumbnails, to copy after the
// commit (ThumbnailCopy).
type BankCopied struct {
	Dropped    []DroppedAsset
	Thumbnails []ThumbnailCopy
}

// DroppedAsset is an image or film a bank write or copy could not copy and
// left out of the question it names (Epo 2026-11-18, no silent deletes): the
// caller cannot read it, it is not ready (or a film is trashed), it is a cover,
// it is over the caller's plan cap, or the id names neither. QuestionID is the
// question written, or for a copy the question copied ("" for what a note or
// set holds, or a paste brought); AssetID is a film's file id. LimitBytes is
// set for one over the caller's cap: that cap, for the app to say so (Epo
// 2026-12-23, "Leave out, tell them").
type DroppedAsset struct {
	QuestionID string `json:"questionId"`
	AssetID    string `json:"assetId"`
	LimitBytes int64  `json:"limitBytes,omitempty" doc:"Set for a film, picture or clip left out as over the caller's plan cap for one: that cap"`
	// Name goes with LimitBytes: the file's, for the app to name it (Epo
	// 2026-12-23, "leaves it out and names it").
	Name string `json:"name,omitempty" doc:"Its file name, with limitBytes"`
	// Number is set when a copy left the whole question out, a part of it
	// having held nothing else (Epo 2026-12-23, "leave that question out"):
	// its number in the bank copied (bankNumbersSQL), which its card shows, or
	// in the quiz.
	Number int `json:"number,omitempty" doc:"Set when the copy left the whole question out, a part of it having held nothing else: the question's number in the bank or quiz it was copied from"`
}

// EmptiedQuestionsError refuses a copy with no question left to make, a move
// of one, or a graded quiz's copy that would leave one out (Epo 2026-12-23,
// "On Continue"): a part of each held only the images or films in Dropped,
// which could not be copied. Dropped's entries all name their question.
type EmptiedQuestionsError struct{ Dropped []DroppedAsset }

func (e *EmptiedQuestionsError) Error() string {
	var said []string
	for _, d := range e.Dropped {
		why := "its film or picture is no longer available"
		if d.LimitBytes > 0 {
			kind := "film"
			if strings.HasPrefix(d.AssetID, "asset_") {
				kind = "file"
			}
			why = fmt.Sprintf("it contains a %s over the user's file limit of %d MB", kind, d.LimitBytes>>20)
		}
		if line := fmt.Sprintf("question %s cannot be copied: %s", d.QuestionID, why); !slices.Contains(said, line) {
			said = append(said, line)
		}
	}
	return strings.Join(said, "; ")
}

func (e *EmptiedQuestionsError) Is(target error) bool { return target == ErrBankQuestionAssets }

// questionLeftOut is dropped, all of one question's, naming the question left
// out with them.
func questionLeftOut(questionID string, number int, dropped []DroppedAsset) []DroppedAsset {
	out := slices.Clone(dropped)
	for i := range out {
		out[i].QuestionID, out[i].Number = questionID, number
	}
	return out
}

// bankNumbersSQL numbers bank $1's questions from 1, newest first, as its page
// and picker show them (Epo 2026-12-23, "first in list to get number 1"). A
// question keeps its number under search, filters and the oldest-first sort;
// adding or deleting one renumbers the older.
const bankNumbersSQL = `SELECT id, row_number() OVER (ORDER BY created_at DESC, id DESC) AS number
	FROM item_bank_questions WHERE bank_id=$1`

// ItemBankShare is one workspace a bank is shared with.
type ItemBankShare struct {
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	IconID      string `json:"iconId"`
	// IconAsset is the workspace's custom icon, signed into IconImageURL.
	IconAsset    string            `json:"-"`
	IconImageURL string            `json:"iconImageUrl,omitempty" readOnly:"true" doc:"A custom icon's image, an hour-stable link; absent for a catalog icon"`
	Role         ItemBankShareRole `json:"role"`
}

// ItemBankPatch changes a bank's settings; nil leaves a field as it is.
// Cover replaces its cover and ClearCover removes it.
type ItemBankPatch struct {
	Name        *string
	Description *string
	Privacy     *ItemBankPrivacy
	Cover       *cover.Cover
	ClearCover  bool
}

// adds is true when the patch adds content or exposure to a bank that is now
// current: a name, a description, a cover, or a wider audience (private to
// link or public, link to public). That needs an editable account; narrowing
// (public to link, anything to private) and removing the cover are recovery
// actions a frozen account keeps, as for workspaces and quizzes.
func (p ItemBankPatch) adds(current ItemBankPrivacy) bool {
	return p.Name != nil || p.Description != nil || p.Cover != nil ||
		(p.Privacy != nil && bankAudience(*p.Privacy) > bankAudience(current))
}

func bankAudience(p ItemBankPrivacy) int {
	switch p {
	case BankLink:
		return 1
	case BankPublic:
		return 2
	}
	return 0
}

// ItemBankQuestion is one question of a bank, keys and all: a bank's readers
// are teachers and the people it was shared with.
type ItemBankQuestion struct {
	ID string `json:"id"`
	// Number is its place in the bank (bankNumbersSQL); 0 from a write.
	Number    int            `json:"number,omitempty" doc:"Its number in the bank, from 1, newest first, whatever the search, tags or order; absent from a write's answer"`
	Question  map[string]any `json:"question"`
	Tags      []string       `json:"tags" nullable:"false"`
	CreatedAt time.Time      `json:"createdAt"`
	UpdatedAt time.Time      `json:"updatedAt"`
	// Dropped is the images and films a write left out
	// (writeBankQuestionTx); routes answer them on their own output, and copy
	// Thumbnails, its new films' (ThumbnailCopy).
	Dropped    []DroppedAsset  `json:"-"`
	Thumbnails []ThumbnailCopy `json:"-"`
}

type ItemBankPage struct {
	Items []ItemBankQuestion `json:"items" nullable:"false"`
	// Total counts every question matching the filter, across pages.
	Total      int    `json:"total"`
	NextCursor string `json:"nextCursor,omitempty"`
}

// ItemBankFilter narrows a bank's list: Query matches its words (SearchText),
// Tags keeps questions holding any of them. Ascending lists the oldest first.
// IDs reads those questions of the bank instead, in the order given, with no
// page.
type ItemBankFilter struct {
	Query     string
	Tags      []string
	Ascending bool
	Limit     int
	Cursor    string
	IDs       []string
}

// BankQuestionIDsMax bounds the questions one read by id names (an MCP
// agent's replace check, a quiz's worth).
const BankQuestionIDsMax = 150

// CleanBankTags trims a question's tags and drops blanks and repeats
// (case-insensitive, first spelling kept). A comma would split the Tags
// filter, so a tag holds none, and a question holds at most
// fieldlimits.BankQuestionTags.
func CleanBankTags(raw []string) ([]string, error) {
	tags := []string{}
	seen := map[string]bool{}
	for _, t := range raw {
		tag := strings.TrimSpace(t)
		if strings.Contains(tag, ",") {
			return nil, ErrBankTagComma
		}
		if key := strings.ToLower(tag); tag != "" && !seen[key] {
			seen[key] = true
			tags = append(tags, tag)
		}
	}
	if len(tags) > fieldlimits.BankQuestionTags {
		return nil, ErrTooManyBankTags
	}
	return tags, nil
}

var bankQuestionSort = listSort{column: "created_at", kind: "time"}

// bankStaffShareSQL is true when bank alias b is shared with a workspace that
// user is staff of (its owner, or an owner or editor member by persisted
// membership) under a live owner; cond narrows the share (bs).
func bankStaffShareSQL(b, user, cond string) string {
	return `EXISTS (SELECT 1 FROM item_bank_shares bs JOIN workspaces bw ON bw.id=bs.workspace_id
		WHERE bs.bank_id=` + b + `.id` + cond + `
			AND (bw.user_id=` + user + ` OR EXISTS (SELECT 1 FROM workspace_members bm
				WHERE bm.workspace_id=bw.id AND bm.user_id=` + user + ` AND bm.role IN ('owner','editor')))
			AND ` + liveWorkspaceSQL("bw.id") + `)`
}

// bankPublicRole is bankRoleSQL's role for a caller who reaches a bank only
// because it is public: a viewer (itemBankRole, publicOnly) whom the bank
// lists leave out (bankListedSQL).
const bankPublicRole = "public"

// bankRoleSQL is user's role on bank alias b (” for none): its owner, else
// the highest role a workspace share admits them to, else a viewer of a link
// or public bank whose link they redeemed, else bankPublicRole on a public
// bank. The bank owner's lifecycle is the caller's to check
// (liveBankOwnerSQL).
func bankRoleSQL(b, user string) string {
	return `CASE WHEN ` + b + `.user_id=` + user + ` THEN 'owner'
		WHEN ` + bankStaffShareSQL(b, user, ` AND bs.role='editor'`) + ` THEN 'editor'
		WHEN ` + bankStaffShareSQL(b, user, "") + ` OR (` + b + `.privacy<>'private' AND EXISTS (SELECT 1
			FROM item_bank_link_grants bg WHERE bg.bank_id=` + b + `.id AND bg.user_id=` + user + `)) THEN 'viewer'
		WHEN ` + b + `.privacy='public' THEN '` + bankPublicRole + `'
		ELSE '' END`
}

// bankListedSQL keeps the rows of a bank list (role is bankRoleSQL's column)
// the caller reaches other than as the public.
const bankListedSQL = `role NOT IN ('', '` + bankPublicRole + `')`

// publicOnly reads bankPublicRole as the viewer it admits.
func (b *ItemBank) publicOnly() {
	if b.Role == bankPublicRole {
		b.Role, b.PublicOnly = BankViewer, true
	}
}

// liveBankOwnerSQL is true when the bank's owner (alias owner) is live: a
// deleted or deletion-pending owner's banks reach nobody, a suspended
// owner's only themself.
func liveBankOwnerSQL(user string) string {
	return `owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL
		AND (owner.suspended_at IS NULL OR owner.id=` + user + `)`
}

// bankReadableSQL is true when user reads the bank whose id is idExpr.
func bankReadableSQL(idExpr, user string) string {
	return `EXISTS (SELECT 1 FROM item_banks rb JOIN users owner ON owner.id=rb.user_id
		WHERE rb.id=` + idExpr + ` AND ` + liveBankOwnerSQL(user) + ` AND (` + bankRoleSQL("rb", user) + `) <> '')`
}

// itemBankCols reads bank alias b for the caller $1, owner alias owner.
var itemBankCols = `b.id, b.name, b.description, b.is_default, b.privacy, b.updated_at,
	(SELECT count(*) FROM item_bank_questions q WHERE q.bank_id=b.id), b.cover, owner.id AS owner_id, ` + authorCols + `, ` + bankRoleSQL("b", "$1")

func scanItemBank(row pgx.CollectableRow) (ItemBank, error) {
	bank := ItemBank{Shares: []ItemBankShare{}}
	err := row.Scan(&bank.ID, &bank.Name, &bank.Description, &bank.IsDefault, &bank.Privacy,
		&bank.UpdatedAt, &bank.Count, &bank.Cover, &bank.Owner.ID, &bank.Owner.Name, &bank.Owner.AvatarURL, &bank.Role)
	bank.publicOnly()
	return bank, err
}

// withOwnerDetails fills the owner-only fields of the banks the caller owns.
func (s *Store) withOwnerDetails(ctx context.Context, q rowsQueryer, banks []ItemBank) error {
	var owned []string
	at := map[string]int{}
	for i, bank := range banks {
		if bank.Role != BankOwner {
			continue
		}
		owned = append(owned, bank.ID)
		at[bank.ID] = i
		if bank.Privacy != BankPrivate {
			banks[i].SharePath = "/open/" + ShareToken(s.shareLinkSecret, bank.ID)
		}
	}
	if len(owned) == 0 {
		return nil
	}
	rows, err := q.Query(ctx, `SELECT s.bank_id, s.workspace_id, w.name, COALESCE(w.icon_id,''), COALESCE(w.icon_asset_id,''), s.role
		FROM item_bank_shares s JOIN workspaces w ON w.id=s.workspace_id
		WHERE s.bank_id = ANY($1::text[]) ORDER BY lower(w.name), w.id`, owned)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var bankID string
		var share ItemBankShare
		if err := rows.Scan(&bankID, &share.WorkspaceID, &share.Name, &share.IconID, &share.IconAsset, &share.Role); err != nil {
			return err
		}
		banks[at[bankID]].Shares = append(banks[at[bankID]].Shares, share)
	}
	return rows.Err()
}

// bankAccess is a bank as one call admits the caller to it.
type bankAccess struct {
	ID, Name  string
	IsDefault bool
	Privacy   ItemBankPrivacy
	Role      ItemBankRole
}

// bankLock is the row lock itemBankRole takes on a bank. Every write to a
// bank or its questions takes bankForUpdate, so a copy's source held
// bankForShare stays as it was read while other copies read it too.
type bankLock string

const (
	bankNoLock    bankLock = ""
	bankForShare  bankLock = " FOR SHARE OF b"
	bankForUpdate bankLock = " FOR UPDATE OF b"
)

// itemBankRole admits the caller to a bank with at least role need: one they
// do not read is not found, one they read without the role is forbidden.
func (s *Store) itemBankRole(ctx context.Context, q rowQueryer, actorID, bankID string, need ItemBankRole, lock bankLock) (bankAccess, error) {
	query := `SELECT b.id, b.name, b.is_default, b.privacy, ` + bankRoleSQL("b", "$2") + `
		FROM item_banks b JOIN users owner ON owner.id=b.user_id
		WHERE b.id=$1 AND ` + liveBankOwnerSQL("$2") + string(lock)
	var access bankAccess
	err := q.QueryRow(ctx, query, bankID, actorID).Scan(&access.ID, &access.Name, &access.IsDefault, &access.Privacy, &access.Role)
	if isNoRows(err) || (err == nil && access.Role == "") {
		return bankAccess{}, ErrNotFound
	}
	if err != nil {
		return bankAccess{}, err
	}
	if access.Role == bankPublicRole {
		access.Role = BankViewer
	}
	if bankRank(access.Role) < bankRank(need) {
		return bankAccess{}, ErrForbidden
	}
	return access, nil
}

// lockItemBankTx admits a write to a bank: the caller's live account, then
// the bank's row, their role read under it. A write that adds content or
// exposure (adds) also needs an editable account, as they pay for what they
// add; a removal or narrowing is a recovery action a frozen account keeps,
// as for workspaces and quizzes (requireAccountMutate).
func (s *Store) lockItemBankTx(ctx context.Context, tx pgx.Tx, actorID, bankID string, need ItemBankRole, adds bool) (bankAccess, error) {
	if err := s.lockAccountSessionsTx(ctx, tx, actorID); err != nil {
		return bankAccess{}, err
	}
	if adds {
		if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
			return bankAccess{}, err
		}
	}
	return s.itemBankRole(ctx, tx, actorID, bankID, need, bankForUpdate)
}

// planLimitsTx is the account's plan limits, read on the transaction's own
// connection.
func (s *Store) planLimitsTx(ctx context.Context, q rowQueryer, userID string) (planlimits.Limits, error) {
	tier, err := s.effectivePlanTierForUser(ctx, q, userID)
	if err != nil {
		return planlimits.Limits{}, err
	}
	return s.PlanLimits(tier)
}

func touchItemBankTx(ctx context.Context, tx pgx.Tx, bankID string) error {
	_, err := tx.Exec(ctx, `UPDATE item_banks SET updated_at=now() WHERE id=$1`, bankID)
	return err
}

// workspaceStaff admits the caller as a workspace's owner or owner or editor
// member by persisted membership; anyone else is not found.
func workspaceStaff(ctx context.Context, q rowQueryer, actorID, wsID string) error {
	member, _, err := workspaceRoles(ctx, q, actorID, wsID)
	if err != nil {
		return err
	}
	if !RoleCanEdit(member) {
		return ErrNotFound
	}
	return nil
}

// ItemBanks lists every bank the caller reaches other than as the public:
// their default first, then their own A–Z, then the others A–Z.
func (s *Store) ItemBanks(ctx context.Context, actorID string) ([]ItemBank, error) {
	rows, err := s.pool.Query(ctx, `WITH reach AS (
			SELECT id FROM item_banks WHERE user_id=$1
			UNION SELECT bs.bank_id FROM item_bank_shares bs JOIN workspaces bw ON bw.id=bs.workspace_id
				WHERE bw.user_id=$1 OR EXISTS (SELECT 1 FROM workspace_members bm
					WHERE bm.workspace_id=bw.id AND bm.user_id=$1 AND bm.role IN ('owner','editor'))
			UNION SELECT bank_id FROM item_bank_link_grants WHERE user_id=$1)
		SELECT * FROM (SELECT `+itemBankCols+` AS role
			FROM item_banks b JOIN reach r ON r.id=b.id JOIN users owner ON owner.id=b.user_id
			WHERE `+liveBankOwnerSQL("$1")+`) x
		WHERE `+bankListedSQL+`
		ORDER BY (role='owner' AND is_default) DESC, role='owner' DESC, lower(name), id`, actorID)
	if err != nil {
		return nil, err
	}
	banks, err := pgx.CollectRows(rows, scanItemBank)
	if err != nil {
		return nil, err
	}
	return banks, s.withOwnerDetails(ctx, s.pool, banks)
}

// WorkspaceItemBanks lists the banks shared with a workspace, A–Z, for its
// staff (workspaceStaff), each with what the workspace may do with it.
func (s *Store) WorkspaceItemBanks(ctx context.Context, actorID, wsID string) ([]ItemBank, error) {
	if err := workspaceStaff(ctx, s.pool, actorID, wsID); err != nil {
		return nil, err
	}
	// A row the caller reaches through no share (the workspace's own staff
	// admission lapsed, as for a suspended owner) is left out.
	rows, err := s.pool.Query(ctx, `SELECT * FROM (SELECT `+itemBankCols+` AS role, s.role AS workspace_role
			FROM item_bank_shares s JOIN item_banks b ON b.id=s.bank_id JOIN users owner ON owner.id=b.user_id
			WHERE s.workspace_id=$2 AND `+liveBankOwnerSQL("$1")+`) x
		WHERE `+bankListedSQL+`
		ORDER BY lower(name), id`, actorID, wsID)
	if err != nil {
		return nil, err
	}
	banks, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ItemBank, error) {
		bank := ItemBank{Shares: []ItemBankShare{}}
		return bank, row.Scan(&bank.ID, &bank.Name, &bank.Description, &bank.IsDefault, &bank.Privacy,
			&bank.UpdatedAt, &bank.Count, &bank.Cover, &bank.Owner.ID, &bank.Owner.Name, &bank.Owner.AvatarURL, &bank.Role, &bank.WorkspaceRole)
	})
	if err != nil {
		return nil, err
	}
	return banks, s.withOwnerDetails(ctx, s.pool, banks)
}

// GetItemBank reads one bank the caller reaches, a public one included.
func (s *Store) GetItemBank(ctx context.Context, actorID, bankID string) (ItemBank, error) {
	return s.getItemBank(ctx, s.pool, actorID, bankID)
}

func (s *Store) getItemBank(ctx context.Context, q rowsQueryer, actorID, bankID string) (ItemBank, error) {
	rows, err := q.Query(ctx, `SELECT `+itemBankCols+`
		FROM item_banks b JOIN users owner ON owner.id=b.user_id
		WHERE b.id=$2 AND `+liveBankOwnerSQL("$1"), actorID, bankID)
	if err != nil {
		return ItemBank{}, err
	}
	bank, err := pgx.CollectExactlyOneRow(rows, scanItemBank)
	if isNoRows(err) || (err == nil && bank.Role == "") {
		return ItemBank{}, ErrNotFound
	}
	if err != nil {
		return ItemBank{}, err
	}
	banks := []ItemBank{bank}
	if err := s.withOwnerDetails(ctx, q, banks); err != nil {
		return ItemBank{}, err
	}
	return banks[0], nil
}

// newItemBankTx makes a bank of the caller's after the account lock, within
// their plan's ItemBanks. An account past it (a downgrade) keeps its banks and
// makes no more.
func (s *Store) newItemBankTx(ctx context.Context, tx pgx.Tx, actorID, name, description string) (string, error) {
	var owned int
	if err := tx.QueryRow(ctx, `SELECT count(*) FROM item_banks WHERE user_id=$1`, actorID).Scan(&owned); err != nil {
		return "", err
	}
	limits, err := s.planLimitsTx(ctx, tx, actorID)
	if err != nil {
		return "", err
	}
	if owned >= limits.ItemBanks {
		return "", ErrTooManyItemBanks
	}
	id := uid("ib")
	_, err = tx.Exec(ctx, `INSERT INTO item_banks (id, user_id, name, description) VALUES ($1,$2,$3,$4)`,
		id, actorID, name, description)
	return id, err
}

// assertBankRoomTx refuses adding questions to an admitted bank past its
// owner's plan's BankQuestions, whoever adds them. A bank past it (its owner
// downgraded) keeps its questions and takes no more.
func (s *Store) assertBankRoomTx(ctx context.Context, tx pgx.Tx, bankID string, adding int) error {
	var owner string
	var held int
	if err := tx.QueryRow(ctx, `SELECT b.user_id, (SELECT count(*) FROM item_bank_questions q WHERE q.bank_id=b.id)
		FROM item_banks b WHERE b.id=$1`, bankID).Scan(&owner, &held); err != nil {
		return err
	}
	limits, err := s.planLimitsTx(ctx, tx, owner)
	if err != nil {
		return err
	}
	if held+adding > limits.BankQuestions {
		return ErrTooManyBankQuestions
	}
	return nil
}

// CreateItemBank makes a bank of the caller's (New bank). With workspaceID,
// made from a workspace's bank list, it is shared with that workspace to edit;
// the caller must be its staff.
func (s *Store) CreateItemBank(ctx context.Context, actorID, name, description, workspaceID string) (ItemBank, error) {
	var bank ItemBank
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockAccountSessionsTx(ctx, tx, actorID); err != nil {
			return err
		}
		if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
			return err
		}
		if workspaceID != "" {
			if err := workspaceStaff(ctx, tx, actorID, workspaceID); err != nil {
				return err
			}
		}
		id, err := s.newItemBankTx(ctx, tx, actorID, name, description)
		if err != nil {
			return err
		}
		if workspaceID != "" {
			if _, err := tx.Exec(ctx, `INSERT INTO item_bank_shares (bank_id, workspace_id, role)
				VALUES ($1,$2,'editor')`, id, workspaceID); err != nil {
				return err
			}
		}
		bank, err = s.getItemBank(ctx, tx, actorID, id)
		return err
	})
	return bank, err
}

// UpdateItemBank changes a bank's name, description or privacy (its owner).
// The default bank keeps its empty name. Whether it adds anything is read
// against the privacy under the row lock (ItemBankPatch.adds).
func (s *Store) UpdateItemBank(ctx context.Context, actorID, bankID string, patch ItemBankPatch) (ItemBank, error) {
	var bank ItemBank
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		access, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankOwner, false)
		if err != nil {
			return err
		}
		if patch.adds(access.Privacy) {
			if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
				return err
			}
		}
		if patch.Name != nil && access.IsDefault {
			return ErrDefaultItemBank
		}
		var storedCover *cover.Cover
		if err := tx.QueryRow(ctx, `SELECT cover FROM item_banks WHERE id=$1`, bankID).Scan(&storedCover); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE item_banks SET name=COALESCE($2,name),
				description=COALESCE($3,description), privacy=COALESCE($4,privacy),
				cover=CASE WHEN $6 THEN NULL ELSE COALESCE($5::jsonb,cover) END, updated_at=now()
			WHERE id=$1`, bankID, patch.Name, patch.Description, patch.Privacy, patch.Cover.Stored(), patch.ClearCover); err != nil {
			return err
		}
		if patch.Cover != nil || patch.ClearCover {
			if err := syncCoverTx(ctx, tx, coverOwner{bankID: bankID}, storedCover, patch.Cover); err != nil {
				return err
			}
		}
		bank, err = s.getItemBank(ctx, tx, actorID, bankID)
		return err
	})
	return bank, err
}

// DeleteItemBank deletes a bank of the caller's for good, with its questions
// and their images, which releases their charges. Quizzes keep their copies.
// The default bank stays.
func (s *Store) DeleteItemBank(ctx context.Context, actorID, bankID string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		access, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankOwner, false)
		if err != nil {
			return err
		}
		if access.IsDefault {
			return ErrDefaultItemBank
		}
		_, err = tx.Exec(ctx, `DELETE FROM item_banks WHERE id=$1`, bankID)
		return err
	})
}

// ShareItemBank shares a bank of the caller's with a workspace they are staff
// of, or changes that share's role, within ItemBankSharesPerBank.
func (s *Store) ShareItemBank(ctx context.Context, actorID, bankID, wsID string, role ItemBankShareRole) (ItemBank, error) {
	var bank ItemBank
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankOwner, true); err != nil {
			return err
		}
		if err := workspaceStaff(ctx, tx, actorID, wsID); err != nil {
			return err
		}
		var others int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM item_bank_shares WHERE bank_id=$1 AND workspace_id<>$2`,
			bankID, wsID).Scan(&others); err != nil {
			return err
		}
		if others >= ItemBankSharesPerBank {
			return ErrTooManyItemBankShares
		}
		if _, err := tx.Exec(ctx, `INSERT INTO item_bank_shares (bank_id, workspace_id, role) VALUES ($1,$2,$3)
			ON CONFLICT (bank_id, workspace_id) DO UPDATE SET role=EXCLUDED.role`, bankID, wsID, role); err != nil {
			return err
		}
		var err error
		bank, err = s.getItemBank(ctx, tx, actorID, bankID)
		return err
	})
	return bank, err
}

// UnshareItemBank takes a workspace's share off a bank of the caller's. What
// its people copied stays theirs.
func (s *Store) UnshareItemBank(ctx context.Context, actorID, bankID, wsID string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankOwner, false); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM item_bank_shares WHERE bank_id=$1 AND workspace_id=$2`, bankID, wsID)
		if err == nil && tag.RowsAffected() == 0 {
			err = ErrNotFound
		}
		return err
	})
}

// DuplicateItemBank copies a bank the caller reads, every question with its
// images and films (charged to the caller), into a new bank of theirs named name, or
// "<name> copy". Over the caller's storage or bank cap nothing is made.
func (s *Store) DuplicateItemBank(ctx context.Context, actorID, bankID, name string) (ItemBank, error) {
	var bank ItemBank
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockAccountSessionsTx(ctx, tx, actorID); err != nil {
			return err
		}
		if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
			return err
		}
		// Held still while it is read (bankForShare).
		source, err := s.itemBankRole(ctx, tx, actorID, bankID, BankViewer, bankForShare)
		if err != nil {
			return err
		}
		var description, ownerName string
		var sourceCover *cover.Cover
		if err := tx.QueryRow(ctx, `SELECT b.description, owner.name, b.cover FROM item_banks b JOIN users owner ON owner.id=b.user_id
			WHERE b.id=$1`, bankID).Scan(&description, &ownerName, &sourceCover); err != nil {
			return err
		}
		if name == "" {
			name = duplicateBankName(source, ownerName)
		}
		id, err := s.newItemBankTx(ctx, tx, actorID, name, description)
		if err != nil {
			return err
		}
		copies, copied, err := s.copyBankQuestionsTx(ctx, tx, actorID, bankID, id, nil, false)
		if err != nil {
			return err
		}
		// The copy keeps the cover, an image one as its own row charged to
		// the caller.
		if sourceCover != nil {
			copied, err := s.copyCoverTx(ctx, tx, sourceCover, coverOwner{bankID: bankID}, coverOwner{bankID: id}, actorID)
			if err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `UPDATE item_banks SET cover=$2 WHERE id=$1`, id, copied); err != nil {
				return err
			}
		}
		bank, err = s.getItemBank(ctx, tx, actorID, id)
		bank.Dropped, bank.Thumbnails = copied.Dropped, copied.Thumbnails
		for _, c := range copies {
			bank.Copies = append(bank.Copies, c.id)
		}
		return err
	})
	return bank, err
}

// duplicateBankName is a duplicate's default name: "<name> copy"; for a
// default bank, the caller's own "My bank copy" and someone else's
// "<owner>’s bank copy"; cut to the name's limit.
func duplicateBankName(source bankAccess, ownerName string) string {
	name := source.Name
	if source.IsDefault {
		name = "My bank"
		if source.Role != BankOwner {
			name = ownerName + "’s bank"
		}
	}
	out := []rune(name + " copy")
	if len(out) > fieldlimits.ItemBankName {
		out = out[:fieldlimits.ItemBankName]
	}
	return strings.TrimSpace(string(out))
}

// CopyItemBankQuestions copies picked questions of a bank the caller reads
// into one they edit, images, films and all, charged to the caller; move also
// deletes them from the source, which the caller must edit, needs storage only
// for what it adds to the caller's account (Epo 2026-12-23, G6) and is refused
// rather than lose an image it cannot copy. It returns the copies' ids, in
// the order of questionIDs, without a question left out.
func (s *Store) CopyItemBankQuestions(ctx context.Context, actorID, sourceID, targetID string, questionIDs []string, move bool) ([]string, BankCopied, error) {
	if sourceID == targetID {
		return nil, BankCopied{}, ErrSameItemBank
	}
	var ids []string
	var copied BankCopied
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if err := s.lockAccountSessionsTx(ctx, tx, actorID); err != nil {
			return err
		}
		if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
			return err
		}
		// A copy's source is held still (bankForShare); a move writes it.
		type admit struct {
			need ItemBankRole
			lock bankLock
		}
		admits := map[string]admit{sourceID: {BankViewer, bankForShare}, targetID: {BankEditor, bankForUpdate}}
		if move {
			admits[sourceID] = admit{BankEditor, bankForUpdate}
		}
		// Both rows in id order, so crossing copies cannot deadlock.
		for _, id := range slices.Sorted(maps.Keys(admits)) {
			if _, err := s.itemBankRole(ctx, tx, actorID, id, admits[id].need, admits[id].lock); err != nil {
				return err
			}
		}
		_, before, err := s.lockedStorageUsageTx(ctx, tx, actorID)
		if err != nil {
			return err
		}
		copies, extras, err := s.copyBankQuestionsTx(ctx, tx, actorID, sourceID, targetID, questionIDs, move)
		if err != nil {
			return err
		}
		copied = extras
		made := make(map[string]string, len(copies))
		for _, c := range copies {
			made[c.from] = c.id
		}
		ids = make([]string, 0, len(copies))
		for _, id := range questionIDs {
			if made[id] != "" {
				ids = append(ids, made[id])
			}
		}
		if !move {
			return nil
		}
		if _, err := tx.Exec(ctx, `DELETE FROM item_bank_questions WHERE bank_id=$1 AND id = ANY($2::text[])`,
			sourceID, questionIDs); err != nil {
			return err
		}
		if err := s.gateStorageGrowthTx(ctx, tx, actorID, before); err != nil {
			return err
		}
		return touchItemBankTx(ctx, tx, sourceID)
	})
	return ids, copied, err
}

// bankCopy is one question copyBankQuestionsTx copied: from the source's
// question to the target's id.
type bankCopy struct{ from, id string }

// copyBankQuestionsTx copies the source bank's questions ids (every one when
// nil) into the target, within its owner's BankQuestions and BankCopyMaxBytes,
// keeping their newest-first order. It reads them bankCopyBatchBytes at a
// time and decodes one at a time, so a copy's memory stays bounded whatever
// it moves. writeBankQuestionTx copies their images and films for the caller; strict
// (a move) refuses an image it cannot copy rather than drop it. A question the
// drop would leave with an empty part is left out whole (Epo 2026-12-23); a
// move, and a copy with nothing left, refuse with EmptiedQuestionsError. The
// caller holds both banks' admission, the source's still. It returns the
// copies, newest first, and what it left out, by the question copied.
func (s *Store) copyBankQuestionsTx(ctx context.Context, tx pgx.Tx, actorID, sourceID, targetID string, ids []string, strict bool) ([]bankCopy, BankCopied, error) {
	query := `SELECT id, number, octet_length(question::text) FROM item_bank_questions JOIN (` + bankNumbersSQL + `) n USING (id) WHERE bank_id=$1`
	args := []any{sourceID}
	if ids != nil {
		query += ` AND id = ANY($2::text[])`
		args = append(args, ids)
	}
	rows, err := tx.Query(ctx, query+` ORDER BY created_at DESC, id DESC`, args...)
	if err != nil {
		return nil, BankCopied{}, err
	}
	type sized struct {
		id     string
		number int
		bytes  int64
	}
	order, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (sized, error) {
		var out sized
		return out, row.Scan(&out.id, &out.number, &out.bytes)
	})
	if err != nil {
		return nil, BankCopied{}, err
	}
	if ids != nil && len(order) != len(ids) {
		return nil, BankCopied{}, ErrNotFound
	}
	var total int64
	for _, q := range order {
		total += q.bytes
	}
	if total > BankCopyMaxBytes {
		return nil, BankCopied{}, ErrBankCopyTooLarge
	}
	if err := s.assertBankRoomTx(ctx, tx, targetID, len(order)); err != nil {
		return nil, BankCopied{}, err
	}
	if len(order) == 0 {
		return nil, BankCopied{}, nil
	}
	limits, err := s.planLimitsTx(ctx, tx, actorID)
	if err != nil {
		return nil, BankCopied{}, err
	}
	type source struct {
		raw  []byte
		tags []string
	}
	copies := make([]bankCopy, 0, len(order))
	var copied BankCopied
	for start := 0; start < len(order); {
		end, size := start, int64(0)
		for end < len(order) && (end == start || size+order[end].bytes <= bankCopyBatchBytes) {
			size += order[end].bytes
			end++
		}
		batch := make([]string, 0, end-start)
		for _, q := range order[start:end] {
			batch = append(batch, q.id)
		}
		rows, err := tx.Query(ctx, `SELECT id, question, tags FROM item_bank_questions WHERE id = ANY($1::text[])`, batch)
		if err != nil {
			return nil, BankCopied{}, err
		}
		read := map[string]source{}
		for rows.Next() {
			var id string
			var q source
			if err := rows.Scan(&id, &q.raw, &q.tags); err != nil {
				rows.Close()
				return nil, BankCopied{}, err
			}
			read[id] = q
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, BankCopied{}, err
		}
		for i, from := range batch {
			q, ok := read[from]
			if !ok {
				return nil, BankCopied{}, ErrNotFound
			}
			delete(read, from)
			var question map[string]any
			if err := json.Unmarshal(q.raw, &question); err != nil {
				return nil, BankCopied{}, err
			}
			id := uid("bq")
			// A microsecond apart, newest first, so the copies list in order.
			if _, err := tx.Exec(ctx, `INSERT INTO item_bank_questions (id, bank_id, question, created_by, created_at)
				VALUES ($1, $2, '{}', $3, now() - make_interval(secs => $4::double precision / 1e6))`,
				id, targetID, actorID, start+i); err != nil {
				return nil, BankCopied{}, err
			}
			written, err := s.writeBankQuestionTx(ctx, tx, actorID, id, question, q.tags,
				bankAssetSource{limits: limits, from: from, number: order[start+i].number, strict: strict})
			if emptied := (*EmptiedQuestionsError)(nil); errors.As(err, &emptied) && !strict {
				// Its images and films already copied, and their charge, go
				// with its row.
				if _, err := tx.Exec(ctx, `DELETE FROM item_bank_questions WHERE id=$1`, id); err != nil {
					return nil, BankCopied{}, err
				}
				copied.Dropped = append(copied.Dropped, emptied.Dropped...)
				continue
			}
			if err != nil {
				return nil, BankCopied{}, err
			}
			copies = append(copies, bankCopy{from: from, id: id})
			for _, dropped := range written.Dropped {
				dropped.QuestionID = from
				copied.Dropped = append(copied.Dropped, dropped)
			}
			copied.Thumbnails = append(copied.Thumbnails, written.Thumbnails...)
		}
		start = end
	}
	if len(copies) == 0 {
		return nil, BankCopied{}, &EmptiedQuestionsError{Dropped: copied.Dropped}
	}
	if err := touchItemBankTx(ctx, tx, targetID); err != nil {
		return nil, BankCopied{}, err
	}
	return copies, copied, nil
}

// ListItemBankQuestions pages through a bank, newest first (oldest with
// Ascending); a search pages through its hits by relevance (listBankSearch).
func (s *Store) ListItemBankQuestions(ctx context.Context, actorID, bankID string, f ItemBankFilter) (ItemBankPage, error) {
	if _, err := s.itemBankRole(ctx, s.pool, actorID, bankID, BankViewer, bankNoLock); err != nil {
		return ItemBankPage{}, err
	}
	if f.IDs != nil {
		return s.bankQuestionsByID(ctx, bankID, f.IDs)
	}
	limit := f.Limit
	if limit <= 0 || limit > listPageMax {
		limit = listPageMax
	}
	where := `q.bank_id=$1`
	args := []any{bankID}
	if len(f.Tags) > 0 {
		args = append(args, f.Tags)
		where += fmt.Sprintf(` AND tags && $%d::text[]`, len(args))
	}
	if q := strings.TrimSpace(f.Query); q != "" {
		return s.listBankSearch(ctx, where, args, q, limit, f.Cursor)
	}
	page := ItemBankPage{Items: []ItemBankQuestion{}}
	if err := s.pool.QueryRow(ctx, `SELECT count(*) FROM item_bank_questions q WHERE `+where, args...).Scan(&page.Total); err != nil {
		return ItemBankPage{}, err
	}
	clause, cursorArgs, err := cursorClause(bankQuestionSort, "id", f.Ascending, f.Cursor, len(args)+1)
	if err != nil {
		return ItemBankPage{}, err
	}
	args = append(args, cursorArgs...)
	args = append(args, limit+1)
	rows, err := s.pool.Query(ctx, `SELECT id, number, question, tags, created_at, updated_at
		FROM item_bank_questions q JOIN (`+bankNumbersSQL+`) n USING (id) WHERE `+where+clause+orderClause(bankQuestionSort, "id", f.Ascending)+
		fmt.Sprintf(` LIMIT $%d`, len(args)), args...)
	if err != nil {
		return ItemBankPage{}, err
	}
	items, err := pgx.CollectRows(rows, scanBankQuestion)
	if err != nil {
		return ItemBankPage{}, err
	}
	page.Items = items
	if len(items) > limit {
		last := items[limit-1]
		page.Items = items[:limit]
		page.NextCursor = encodeListCursor(cursorPrimary(bankQuestionSort, last.CreatedAt, "", 0), last.ID)
	}
	return page, nil
}

// bankQuestionsByID reads the named questions of the bank, in the order given;
// an id the bank does not hold is left out, and Total counts what was found.
func (s *Store) bankQuestionsByID(ctx context.Context, bankID string, ids []string) (ItemBankPage, error) {
	if len(ids) > BankQuestionIDsMax {
		return ItemBankPage{}, ErrTooManyBankQuestionIDs
	}
	rows, err := s.pool.Query(ctx, `SELECT q.id, numbered.number, q.question, q.tags, q.created_at, q.updated_at
		FROM unnest($2::text[]) WITH ORDINALITY AS pick(id, n)
		JOIN item_bank_questions q ON q.id=pick.id AND q.bank_id=$1
		JOIN (`+bankNumbersSQL+`) numbered ON numbered.id=q.id
		ORDER BY pick.n`, bankID, ids)
	if err != nil {
		return ItemBankPage{}, err
	}
	items, err := pgx.CollectRows(rows, scanBankQuestion)
	if err != nil {
		return ItemBankPage{}, err
	}
	return ItemBankPage{Items: items, Total: len(items)}, nil
}

// searchCursor marks a ranked search page's cursor (a bank's, Explore's),
// which carries its offset: the hits are re-ranked on every page, a bank
// holding at most its owner's BankQuestions of them.
const searchCursor = "search"

// searchOffset reads a ranked search page's cursor; "" is the first page.
func searchOffset(cursor string) (int, error) {
	primary, id, ok, err := decodeListCursor(cursor)
	if err != nil || !ok {
		return 0, err
	}
	n, err := strconv.Atoi(primary)
	if id != searchCursor || err != nil || n < 0 {
		return 0, ErrInvalidCursor
	}
	return n, nil
}

// listBankSearch is a bank search with typos tolerated as global search does
// them (search_typos, migration 0172; Epo 2026-11-15, "can u see the commit
// f24396c9c and whether we can added something similar"): a question matches
// when its text holds the query or each query word is within the edits its
// length allows. Hits holding the query as typed come first, then fewer
// typos, then the newest; a hit with typos shows only while fewer than
// searchFewHits hits are closer (Search's fewestTypos), so a close match is
// not buried under loose ones.
func (s *Store) listBankSearch(ctx context.Context, where string, args []any, query string, limit int, cursor string) (ItemBankPage, error) {
	offset, err := searchOffset(cursor)
	if err != nil {
		return ItemBankPage{}, err
	}
	args = append(args, containsPattern(query), strings.ToLower(query), searchFewHits, limit+1, offset)
	n := len(args)
	// One pass: search_typos is skipped for a question holding the query, and
	// closer counts the hits with fewer typos by a window, not per row.
	rows, err := s.pool.Query(ctx, fmt.Sprintf(`WITH matched AS (
			SELECT * FROM (
				SELECT q.*, q.search_text LIKE $%[1]d AS phrase,
					CASE WHEN q.search_text LIKE $%[1]d THEN 0 ELSE search_typos(q.search_text, $%[2]d) END AS typos
				FROM item_bank_questions q WHERE %[6]s) m
			WHERE typos IS NOT NULL),
		ranked AS (SELECT *, count(*) OVER (ORDER BY typos RANGE BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS closer
			FROM matched)
		SELECT id, number, question, tags, created_at, updated_at, count(*) OVER ()
		FROM ranked q JOIN (%[7]s) n USING (id) WHERE closer < $%[3]d
		ORDER BY phrase DESC, typos, created_at DESC, id DESC LIMIT $%[4]d OFFSET $%[5]d`,
		n-4, n-3, n-2, n-1, n, where, bankNumbersSQL), args...)
	if err != nil {
		return ItemBankPage{}, err
	}
	// The total rides on every row; a page past the end has none, and the
	// lists read the total from their first page.
	page := ItemBankPage{Items: []ItemBankQuestion{}}
	items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (ItemBankQuestion, error) {
		var item ItemBankQuestion
		var raw []byte
		if err := row.Scan(&item.ID, &item.Number, &raw, &item.Tags, &item.CreatedAt, &item.UpdatedAt, &page.Total); err != nil {
			return item, err
		}
		return item, json.Unmarshal(raw, &item.Question)
	})
	if err != nil {
		return ItemBankPage{}, err
	}
	page.Items = items
	if len(items) > limit {
		page.Items = items[:limit]
		page.NextCursor = encodeListCursor(strconv.Itoa(offset+limit), searchCursor)
	}
	return page, nil
}

func scanBankQuestion(row pgx.CollectableRow) (ItemBankQuestion, error) {
	var item ItemBankQuestion
	var raw []byte
	if err := row.Scan(&item.ID, &item.Number, &raw, &item.Tags, &item.CreatedAt, &item.UpdatedAt); err != nil {
		return item, err
	}
	return item, json.Unmarshal(raw, &item.Question)
}

// ItemBankTag is a tag a bank's questions hold and how many hold it.
type ItemBankTag struct {
	Name  string `json:"name"`
	Count int    `json:"count" doc:"Questions holding it"`
}

// ItemBankTags is every tag a bank's questions hold with how many hold it, in
// name order, for its Tags filter and its page's topics.
func (s *Store) ItemBankTags(ctx context.Context, actorID, bankID string) ([]ItemBankTag, error) {
	if _, err := s.itemBankRole(ctx, s.pool, actorID, bankID, BankViewer, bankNoLock); err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `SELECT t, count(*) FROM item_bank_questions, unnest(tags) t
		WHERE bank_id=$1 GROUP BY t ORDER BY t`, bankID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[ItemBankTag])
}

// CreateItemBankQuestion copies a question into a bank the caller edits (New
// question, Add to bank). The images, films and drawn samples it names that the
// caller may read are copied for it, charged to the caller.
func (s *Store) CreateItemBankQuestion(ctx context.Context, actorID, bankID string, question map[string]any, tags []string) (ItemBankQuestion, error) {
	return s.createItemBankQuestion(ctx, actorID, bankID, question, tags, false)
}

// AddToItemBank is CreateItemBankQuestion for a question copied from another
// item: as every copy does, it leaves out a film over the caller's per-file
// cap and names it (Epo 2026-12-23, "One rule everywhere"), which a save
// refuses.
func (s *Store) AddToItemBank(ctx context.Context, actorID, bankID string, question map[string]any, tags []string) (ItemBankQuestion, error) {
	return s.createItemBankQuestion(ctx, actorID, bankID, question, tags, true)
}

func (s *Store) createItemBankQuestion(ctx context.Context, actorID, bankID string, question map[string]any, tags []string, copied bool) (ItemBankQuestion, error) {
	var item ItemBankQuestion
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankEditor, true); err != nil {
			return err
		}
		if err := s.assertBankRoomTx(ctx, tx, bankID, 1); err != nil {
			return err
		}
		id := uid("bq")
		if _, err := tx.Exec(ctx, `INSERT INTO item_bank_questions (id, bank_id, question, created_by)
			VALUES ($1, $2, '{}', $3)`, id, bankID, actorID); err != nil {
			return err
		}
		limits, err := s.planLimitsTx(ctx, tx, actorID)
		if err != nil {
			return err
		}
		if item, err = s.writeBankQuestionTx(ctx, tx, actorID, id, question, tags, bankAssetSource{limits: limits, leaveOut: copied}); err != nil {
			return err
		}
		return touchItemBankTx(ctx, tx, bankID)
	})
	return item, err
}

// UpdateItemBankQuestion replaces a bank question and its tags. Images and
// films it no longer names are deleted; new ones are copied as on create.
func (s *Store) UpdateItemBankQuestion(ctx context.Context, actorID, bankID, id string, question map[string]any, tags []string) (ItemBankQuestion, error) {
	var item ItemBankQuestion
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankEditor, true); err != nil {
			return err
		}
		var found bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM item_bank_questions
			WHERE id=$1 AND bank_id=$2)`, id, bankID).Scan(&found); err != nil {
			return err
		}
		if !found {
			return ErrNotFound
		}
		limits, err := s.planLimitsTx(ctx, tx, actorID)
		if err != nil {
			return err
		}
		if item, err = s.writeBankQuestionTx(ctx, tx, actorID, id, question, tags, bankAssetSource{limits: limits}); err != nil {
			return err
		}
		return touchItemBankTx(ctx, tx, bankID)
	})
	return item, err
}

// DeleteItemBankQuestion deletes a bank question; its images and films go with
// it.
func (s *Store) DeleteItemBankQuestion(ctx context.Context, actorID, bankID, id string) error {
	return s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.lockItemBankTx(ctx, tx, actorID, bankID, BankEditor, false); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `DELETE FROM item_bank_questions WHERE id=$1 AND bank_id=$2`, id, bankID)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return touchItemBankTx(ctx, tx, bankID)
	})
}

// writeBankQuestionTx stores an admitted question on row id: it inserts the
// canvases an agent drew for it (WithDrawnAssets), keeps the row's own
// images, copies the others the caller may read (adoptBankAssetsTx),
// drops the rest (RewriteAssetIDs), deletes the row's images it no longer
// names, does the same for its films (adoptBankFilmsTx), then saves the
// content, tags and search text.
func (s *Store) writeBankQuestionTx(ctx context.Context, tx pgx.Tx, actorID, id string, question map[string]any, tags []string, from bankAssetSource) (ItemBankQuestion, error) {
	// Topics are a workspace's, and a bank belongs to no workspace.
	delete(question, "topicIds")
	if err := s.insertDrawnBankAssetsTx(ctx, tx, actorID, id); err != nil {
		return ItemBankQuestion{}, err
	}
	named := questions.AssetIDs(question)
	idMap, over, err := s.adoptBankAssetsTx(ctx, tx, actorID, id, named, from)
	if err != nil {
		return ItemBankQuestion{}, err
	}
	var dropped []DroppedAsset
	for _, assetID := range named {
		out := over[assetID]
		out.QuestionID, out.AssetID = id, assetID
		if _, ok := idMap[assetID]; !ok && !slices.Contains(dropped, out) {
			dropped = append(dropped, out)
		}
	}
	if !questions.RewriteAssetIDs(question, idMap) {
		if from.from == "" {
			// The cap is the reason only when nothing else was lost.
			if len(dropped) > 0 && !slices.ContainsFunc(dropped, func(lost DroppedAsset) bool { return lost.LimitBytes == 0 }) {
				return ItemBankQuestion{}, &FileTooLargeError{LimitBytes: dropped[0].LimitBytes, Name: dropped[0].Name}
			}
			return ItemBankQuestion{}, ErrBankQuestionAssets
		}
		// Refused with what its films lose too.
		_, _, err := s.adoptBankFilmsTx(ctx, tx, actorID, id, question, from, dropped, false)
		return ItemBankQuestion{}, err
	}
	for _, lost := range dropped {
		if from.strict && lost.LimitBytes > 0 {
			return ItemBankQuestion{}, &FileTooLargeError{LimitBytes: lost.LimitBytes, Name: lost.Name}
		}
	}
	// The pictures on its canvases, its own now, fit a board (P8).
	if err := checkCanvasPicturesTx(ctx, tx, questions.QuestionPictures(question), func(asset EditorAsset) bool {
		return asset.BankQuestionID == id
	}); err != nil {
		return ItemBankQuestion{}, err
	}
	kept := make([]string, 0, len(idMap))
	for _, assetID := range idMap {
		kept = append(kept, assetID)
	}
	if _, err := tx.Exec(ctx, `DELETE FROM editor_assets WHERE bank_question_id=$1 AND NOT (id = ANY($2::text[]))`, id, kept); err != nil {
		return ItemBankQuestion{}, err
	}
	droppedFilms, thumbnails, err := s.adoptBankFilmsTx(ctx, tx, actorID, id, question, from, dropped, true)
	if err != nil {
		return ItemBankQuestion{}, err
	}
	content, err := json.Marshal(question)
	if err != nil {
		return ItemBankQuestion{}, err
	}
	if tags == nil {
		tags = []string{}
	}
	rows, err := tx.Query(ctx, `UPDATE item_bank_questions q
		SET question=$2, tags=$3, search_text=$4, updated_at=now()
		WHERE id=$1 RETURNING id, 0, question, tags, created_at, updated_at`,
		id, content, tags, questions.SearchText(question))
	if err != nil {
		return ItemBankQuestion{}, err
	}
	item, err := pgx.CollectExactlyOneRow(rows, scanBankQuestion)
	item.Dropped, item.Thumbnails = append(dropped, droppedFilms...), thumbnails
	return item, err
}

// bankAssetSource is where a bank question's images come from, as
// adoptBankAssetsTx admits them.
type bankAssetSource struct {
	// limits are the caller's plan limits, read once per write.
	limits planlimits.Limits
	// from is the bank question copied, in a bank the caller was admitted to
	// read: its own images need no read check, and no other is taken. Empty
	// for a question the caller sent, whose images are checked one by one.
	from string
	// number is from's in its bank, for what a copy says it left out.
	number int
	// strict refuses the write when an image still there cannot be copied
	// (a move, which would lose it); otherwise it is dropped. A move also
	// gates storage itself, once its source is gone.
	strict bool
	// leaveOut drops a film over the caller's cap from a question the caller
	// sent, as a copy does (Add to bank); a save refuses it.
	leaveOut bool
}

// adoptBankAssetsTx maps each asset id the question names to the bank
// question's own: its own keeps its id; the caller's finished upload through
// the question's bank's question-uploads route, still in the trash, becomes
// its own, keeping its id and its charge (Epo 2026-12-08); another the caller
// may read (the resolve rule, or from's own), ready and under the caller's
// plan cap becomes a new ready row sharing the stored object, charged to the
// caller after the storage gate. Anything else, another's upload no save took
// included, maps to nothing, or refuses a strict write; over names those past
// the cap, for the caller to refuse a strict write with every reason.
func (s *Store) adoptBankAssetsTx(ctx context.Context, tx pgx.Tx, actorID, questionID string, ids []string, from bankAssetSource) (idMap map[string]string, over map[string]DroppedAsset, err error) {
	idMap, over = map[string]string{}, map[string]DroppedAsset{}
	if len(ids) == 0 {
		return idMap, over, nil
	}
	// Share-locking the sources holds off their deletion, so each copied path
	// still has a blob reference when the copies add theirs.
	rows, err := tx.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets
		WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE`, ids)
	if err != nil {
		return nil, nil, err
	}
	sources, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorAsset, error) { return scanEditorAsset(row) })
	if err != nil {
		return nil, nil, err
	}
	var copies []EditorAsset
	var paths []string
	var bytes int64
	var taken []string
	bankID := ""
	for _, asset := range sources {
		if asset.BankQuestionID == questionID {
			idMap[asset.ID] = asset.ID
			continue
		}
		if asset.ItemBankID != "" && asset.Purpose != "cover" && asset.BankQuestionID == "" {
			if bankID == "" {
				if err := tx.QueryRow(ctx, `SELECT bank_id FROM item_bank_questions WHERE id=$1`, questionID).Scan(&bankID); err != nil {
					return nil, nil, err
				}
			}
			if asset.Status == "ready" && asset.ItemBankID == bankID && asset.CreatedBy != nil && *asset.CreatedBy == actorID {
				idMap[asset.ID] = asset.ID
				taken = append(taken, asset.ID)
			} else if from.strict {
				return nil, nil, ErrBankQuestionAssets
			}
			continue
		}
		ok := asset.Status == "ready" && asset.Purpose != "cover"
		if ok && from.from != "" {
			ok = asset.BankQuestionID == from.from
		} else if ok {
			if ok, err = s.editorAssetReadable(ctx, tx, actorID, asset); err != nil {
				return nil, nil, err
			}
		}
		if limit := from.limits.EditorAssetBytes(asset.Purpose); ok && asset.SizeBytes > limit {
			ok, over[asset.ID] = false, DroppedAsset{LimitBytes: limit, Name: asset.Name}
		}
		if !ok {
			if _, large := over[asset.ID]; from.strict && !large {
				return nil, nil, ErrBankQuestionAssets
			}
			continue
		}
		copies = append(copies, asset)
		paths = append(paths, asset.ObjectPath)
		bytes += asset.SizeBytes
	}
	if len(taken) > 0 {
		if _, err := tx.Exec(ctx, `UPDATE editor_assets SET bank_question_id=$1, trashed_at=NULL
			WHERE id = ANY($2::text[])`, questionID, taken); err != nil {
			return nil, nil, err
		}
	}
	if len(copies) == 0 {
		return idMap, over, nil
	}
	if err := lockCloneBlobPathsTx(ctx, tx, paths); err != nil {
		return nil, nil, err
	}
	if !from.strict {
		if err := s.gateStorageTx(ctx, tx, actorID, bytes); err != nil {
			return nil, nil, err
		}
	}
	for _, asset := range copies {
		newID := copiedAssetID(asset.ID)
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, bank_question_id, user_id, created_by, name, purpose, object_path,
			 content_type, size_bytes, status, etag, completed_at, thumbnail_key, thumbnail_bytes, board)
			VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,'ready',$9,now(),
			 (SELECT thumbnail_key FROM editor_assets WHERE id=$10),
			 (SELECT COALESCE(sum(thumbnail_bytes), 0) FROM editor_assets WHERE id=$10),
			 (SELECT board FROM editor_assets WHERE id=$10))`,
			newID, questionID, actorID, asset.Name, asset.Purpose, asset.ObjectPath,
			asset.ContentType, asset.SizeBytes, nullStr(asset.ETag), asset.ID); err != nil {
			return nil, nil, err
		}
		idMap[asset.ID] = newID
	}
	return idMap, over, nil
}

// bankAssetReadable admits who may read the bank question's images: the
// bank's readers, viewers included (itemBankRole).
func (s *Store) bankAssetReadable(ctx context.Context, q rowQueryer, actorID string, asset EditorAsset) (bool, error) {
	var bankID string
	err := q.QueryRow(ctx, `SELECT bank_id FROM item_bank_questions WHERE id=$1`, asset.BankQuestionID).Scan(&bankID)
	if err != nil {
		if isNoRows(err) {
			return false, ErrNotFound
		}
		return false, err
	}
	_, err = s.itemBankRole(ctx, q, actorID, bankID, BankViewer, bankNoLock)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return err == nil, err
}

// BankQuiz is a quiz made from picked bank questions (Add quiz's From the
// bank) in workspace WorkspaceID.
type BankQuiz struct {
	ActorID, BankID            string
	WorkspaceID, WorkspaceName string
	QuestionIDs                []string
	Title                      string
	// GradedQuiz: made with its graded quiz (Material.GradedQuiz).
	GradedQuiz *AssignmentForm
	// Hidden: starts hidden from members (the request handler sets it).
	Hidden bool
	// TopicID files the quiz in a topic of the workspace (the handler checks
	// it is one).
	TopicID *string
}

// CheckBankQuiz is what a quiz made in workspaceID of the picked questions
// would leave out, writing nothing: New graded quiz's picker asks on Next (Epo
// 2026-12-23, "On Continue").
func (s *Store) CheckBankQuiz(ctx context.Context, actorID, bankID, workspaceID string, questionIDs []string) ([]DroppedAsset, error) {
	picked, err := s.readBankCopies(ctx, actorID, bankID, workspaceID, questionIDs)
	return picked.dropped, err
}

// CreateQuizFromBank copies the picked questions, in the order given, into a
// new quiz material in the workspace (readBankCopies, createQuizCopyTx). A
// graded quiz's copy takes every one of them or none.
func (s *Store) CreateQuizFromBank(ctx context.Context, in BankQuiz) (Material, BankCopied, error) {
	picked, err := s.readBankCopies(ctx, in.ActorID, in.BankID, in.WorkspaceID, in.QuestionIDs)
	if err != nil {
		return Material{}, BankCopied{}, err
	}
	if in.GradedQuiz != nil {
		leftOut := slices.DeleteFunc(slices.Clone(picked.dropped), func(d DroppedAsset) bool { return d.Number == 0 })
		if len(leftOut) > 0 {
			return Material{}, BankCopied{}, &EmptiedQuestionsError{Dropped: leftOut}
		}
	}
	var lost []LostCanvas
	if in.GradedQuiz != nil && !in.GradedQuiz.Draft {
		owns := func(i int, asset EditorAsset) bool { return asset.BankQuestionID == picked.from[i] }
		if lost, err = s.drawCopiedPictures(ctx, picked.sources, owns); err != nil {
			return Material{}, BankCopied{}, err
		}
	}
	var id string
	copied := BankCopied{Dropped: picked.dropped}
	err = s.inTx(ctx, func(tx pgx.Tx) error {
		id, _, copied.Thumbnails, err = s.createQuizCopyTx(ctx, tx, Material{
			CreatedBy: in.ActorID, WorkspaceID: in.WorkspaceID, WorkspaceName: in.WorkspaceName,
			Title: in.Title, GradedQuiz: in.GradedQuiz, Hidden: in.Hidden, TopicID: in.TopicID,
		}, picked, lost, time.Now())
		return err
	})
	if err != nil {
		return Material{}, BankCopied{}, err
	}
	mt, err := s.GetMaterial(ctx, id)
	return mt, copied, err
}

// QuizCopy makes a graded quiz from a copy of an existing quiz's questions
// (Epo 2026-11-16: last term's graded quiz, or a practice quiz, reused).
type QuizCopy struct {
	ActorID                    string
	WorkspaceID, WorkspaceName string
	// SourceID is the quiz copied, in WorkspaceID; Questions its questions as
	// they are now (live edits projected).
	SourceID  string
	Questions []map[string]any
	Title     string
	Form      AssignmentForm
}

// CopyQuizToGradedQuiz makes a new hidden quiz of the source's questions, with
// fresh ids and their images copied (copyQuestions, createQuizCopyTx), owned
// by the graded quiz its form makes, all in one transaction. Its films stay
// those of the workspace, one moved away since copied back (planFilms). A
// question that would lose a part's only image or film refuses the copy, by
// its number in the quiz (EmptiedQuestionsError). It also answers the film
// copies' thumbnails and what was over the actor's per-file limits.
func (s *Store) CopyQuizToGradedQuiz(ctx context.Context, in QuizCopy, now time.Time) (Assignment, MaterialCopied, error) {
	if err := checkGradedQuizForm(in.Form); err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	var lost []LostCanvas
	if !in.Form.Draft {
		var err error
		if lost, err = s.drawCopiedPictures(ctx, in.Questions, materialOwns(in.SourceID)); err != nil {
			return Assignment{}, MaterialCopied{}, err
		}
	}
	var named, films []string
	for _, q := range in.Questions {
		named = append(named, questions.AssetIDs(q)...)
		films = append(films, questionFilmIDs(q)...)
	}
	limits, err := s.PayerPlanLimits(ctx, in.ActorID)
	if err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	// Each named image still there that the source quiz holds and that fits the
	// actor's per-file limits.
	present, large := map[string]string{}, map[string]DroppedAsset{}
	rows, err := s.pool.Query(ctx, `SELECT id, name, purpose, size_bytes FROM editor_assets
		WHERE id=ANY($1::text[]) AND material_id=$2 AND status='ready' AND trashed_at IS NULL`, named, in.SourceID)
	if err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	var id, name, purpose string
	var size int64
	if _, err := pgx.ForEachRow(rows, []any{&id, &name, &purpose, &size}, func() error {
		if limit := limits.EditorAssetBytes(purpose); size > limit {
			large[id] = DroppedAsset{LimitBytes: limit, Name: name}
		} else {
			present[id] = in.SourceID
		}
		return nil
	}); err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	plan, err := s.planFilms(ctx, s.pool, limits, filmTarget{workspaceID: in.WorkspaceID, ownerID: in.ActorID}, films,
		s.takesFilm(ctx, s.pool, in.ActorID))
	if err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	maps.Copy(plan.over, large)
	owners, from := make([]string, len(in.Questions)), make([]string, len(in.Questions))
	var copied MaterialCopied
	var emptied []DroppedAsset
	for i, q := range in.Questions {
		owners[i] = in.SourceID
		from[i], _ = q["id"].(string)
		if lost, whole := plan.losses(cloneQuestion(q), from[i], func(id string) bool { return present[id] != "" }, nil); !whole {
			emptied = append(emptied, questionLeftOut(from[i], i+1, lost)...)
		} else {
			copied.Dropped = append(copied.Dropped, slices.DeleteFunc(lost, func(d DroppedAsset) bool { return d.LimitBytes == 0 })...)
		}
	}
	if len(emptied) > 0 {
		return Assignment{}, MaterialCopied{}, &EmptiedQuestionsError{Dropped: emptied}
	}
	picked, err := copyQuestions(in.Questions, owners, present, true, true)
	if err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	picked.linkFilms(plan, from, nil)
	var assignmentID string
	err = s.inTx(ctx, func(tx pgx.Tx) error {
		_, assignmentID, copied.Thumbnails, err = s.createQuizCopyTx(ctx, tx, Material{
			CreatedBy: in.ActorID, WorkspaceID: in.WorkspaceID, WorkspaceName: in.WorkspaceName,
			Title: in.Title, GradedQuiz: &in.Form, Hidden: true,
		}, picked, lost, now)
		return err
	})
	if err != nil {
		return Assignment{}, MaterialCopied{}, err
	}
	made, err := s.GetAssignment(ctx, in.ActorID, assignmentID, now)
	return made, copied, err
}

// createQuizCopyTx writes copied questions as a new quiz mt with their images
// and films, and its graded quiz when mt carries one (makeGradedQuizTx).
func (s *Store) createQuizCopyTx(ctx context.Context, tx pgx.Tx, mt Material, picked quizCopies, lost []LostCanvas, now time.Time) (quizID, assignmentID string, thumbnails []ThumbnailCopy, err error) {
	encoded, err := json.Marshal(picked.questions)
	if err != nil {
		return "", "", nil, err
	}
	mt.Kind, mt.Privacy = MaterialQuiz, "private"
	if mt.Content, err = materialdoc.QuizDocument(encoded, nil); err != nil {
		return "", "", nil, err
	}
	// The material's workspace and account locks come first, as for a
	// pasted image (AdoptEditorAssets).
	if mt.ID, err = s.createMaterialTx(ctx, tx, mt); err != nil {
		return "", "", nil, err
	}
	if err := s.copyQuizAssetsTx(ctx, tx, mt.CreatedBy, mt.WorkspaceID, mt.ID, picked); err != nil {
		return "", "", nil, err
	}
	if thumbnails, err = s.copyQuizFilmsTx(ctx, tx, mt.CreatedBy, mt.WorkspaceID, mt.TopicID, mt.Hidden || mt.GradedQuiz != nil, picked); err != nil {
		return "", "", nil, err
	}
	if err := linkFilmsTx(ctx, tx, mt.ID, mt.CreatedBy, slices.Collect(maps.Values(picked.filmLinks))); err != nil {
		return "", "", nil, err
	}
	if len(lost) > 0 {
		draft := *mt.GradedQuiz
		draft.Draft = true
		mt.GradedQuiz = &draft
	}
	assignmentID, err = s.makeGradedQuizTx(ctx, tx, mt, now)
	if err != nil || len(lost) == 0 {
		return mt.ID, assignmentID, thumbnails, err
	}

	// Queue against the new quiz's immutable assets. No second bucket
	// check, and a refusal rolls back the material and all its charges.
	quiz := AssignmentQuiz{Questions: picked.questions}
	if err := tx.QueryRow(ctx, `SELECT revision FROM materials WHERE id=$1`, mt.ID).Scan(&quiz.Revision); err != nil {
		return "", "", nil, err
	}
	if _, _, _, err := s.publishChecksTx(ctx, tx, assignmentID, mt.WorkspaceID, mt.CreatedBy, "", quiz, now); err != nil {
		return "", "", nil, err
	}
	for i, c := range lost {
		c.Board, c.Image = picked.assets[c.Board], picked.assets[c.Image]
		if c.Board == "" || c.Image == "" {
			return "", "", nil, ErrBankQuestionAssets
		}
		for hash, sourceID := range c.Pictures {
			if picked.assets[sourceID] == "" {
				return "", "", nil, ErrBankQuestionAssets
			}
			c.Pictures[hash] = picked.assets[sourceID]
		}
		lost[i] = c
	}
	return mt.ID, assignmentID, thumbnails, queueCanvasPublishTx(ctx, tx, mt.CreatedBy, assignmentID, quiz, lost)
}

// CopyBankQuestionsToQuiz copies the picked questions, in the order given, for
// the quiz editor's From the bank (Epo 2026-11-15): their images become the
// quiz's own (readBankCopies, copyQuizAssetsTx), their films files of its
// workspace (copyQuizFilmsTx), and the copies come back for the editor to
// insert through its live rooms, which own the quiz's content; nothing here
// writes it. An image copy the editor never inserts is trashed by the quiz's
// next save that does not name it (pruneMaterialAssetsTx), as an uploaded
// image left out is; a film copy stays in Files, where the next add of that
// film links it. The caller edits the quiz (the handler's check).
func (s *Store) CopyBankQuestionsToQuiz(ctx context.Context, actorID, quizID, bankID string, questionIDs []string) (BankQuizCopies, error) {
	quiz, err := s.GetMaterial(ctx, quizID)
	if err != nil {
		return BankQuizCopies{}, err
	}
	if quiz.Kind != MaterialQuiz {
		return BankQuizCopies{}, ErrNotFound
	}
	picked, err := s.readBankCopies(ctx, actorID, bankID, quiz.WorkspaceID, questionIDs)
	if err != nil {
		return BankQuizCopies{}, err
	}
	out := BankQuizCopies{Questions: picked.questions, Dropped: picked.dropped}
	if len(picked.assets) > 0 || len(picked.filmLinks) > 0 {
		err = s.inTx(ctx, func(tx pgx.Tx) error {
			// The quiz's own upload locks, which also find it live there.
			if _, err := s.lockEditorAssetScopeTx(ctx, tx, quiz.WorkspaceID, quizID, actorID); err != nil {
				return err
			}
			if err := s.copyQuizAssetsTx(ctx, tx, actorID, quiz.WorkspaceID, quizID, picked); err != nil {
				return err
			}
			// An embedded quiz is hidden as its note is.
			var hidden bool
			if err := tx.QueryRow(ctx, `SELECT `+materialHiddenSQL+` FROM materials q
				JOIN materials m ON m.id=COALESCE(q.parent_material_id, q.id) WHERE q.id=$1`, quizID).Scan(&hidden); err != nil {
				return err
			}
			out.Thumbnails, err = s.copyQuizFilmsTx(ctx, tx, actorID, quiz.WorkspaceID, quiz.TopicID, hidden, picked)
			return err
		})
		if err != nil {
			return BankQuizCopies{}, err
		}
	}
	for _, copied := range picked.assets {
		out.AssetIDs = append(out.AssetIDs, copied)
	}
	for _, source := range picked.films {
		out.FilmIDs = append(out.FilmIDs, picked.filmLinks[source])
	}
	return out, nil
}

// BankQuizCopies is what CopyBankQuestionsToQuiz made: the copies for the
// quiz, the images and films they left out, and the quiz's new image rows and
// its workspace's new film files, charged to the caller, with those films'
// thumbnails to copy (ThumbnailCopy).
type BankQuizCopies struct {
	Questions  []map[string]any
	Dropped    []DroppedAsset
	AssetIDs   []string
	FilmIDs    []string
	Thumbnails []ThumbnailCopy
}

// quizCopies is questions rewritten for a new quiz, picked from a bank or a
// quiz, with the images to copy for it.
type quizCopies struct {
	questions []map[string]any
	// sources are the questions copied, as their owners hold them (their own
	// asset ids), for the canvas pictures a published copy draws first.
	sources []map[string]any
	// from are the bank questions copied, one per question.
	from   []string
	assets map[string]string // source asset id -> the quiz's copy
	owners map[string]string // source asset id -> its bank question, or its quiz
	// fromQuiz: the sources are a quiz's images (material_id), not a bank's.
	fromQuiz bool
	// films are the films to copy into the quiz's workspace and filmLinks what
	// each film becomes there, a new copy or the one there already (planFilms).
	films     []string
	filmLinks map[string]string
	// dropped is the images and films left out, by the question copied
	// (owners).
	dropped []DroppedAsset
}

// readBankCopies reads the picked questions, in the order given, rewritten by
// copyQuestions: one question may sit in a bank twice, and each copy gets
// fresh ids. The caller must read the bank; the image copies are charged to
// them (uploader pays). An image no longer there is one whose payer's account
// was purged. A copy follows its quiz's topic. Its films become those of the
// quiz's workspace ("" for none, planFilms). A question whose dropped
// images or films would leave a part empty is left out whole (Epo 2026-12-23);
// with none left it is EmptiedQuestionsError.
func (s *Store) readBankCopies(ctx context.Context, actorID, bankID, workspaceID string, questionIDs []string) (quizCopies, error) {
	if _, err := s.itemBankRole(ctx, s.pool, actorID, bankID, BankViewer, bankNoLock); err != nil {
		return quizCopies{}, err
	}
	rows, err := s.pool.Query(ctx, `SELECT id, number, question FROM item_bank_questions JOIN (`+bankNumbersSQL+`) n USING (id)
		WHERE bank_id=$1 AND id = ANY($2::text[])`, bankID, questionIDs)
	if err != nil {
		return quizCopies{}, err
	}
	byID, numbers := map[string]map[string]any{}, map[string]int{}
	for rows.Next() {
		var id string
		var number int
		var raw []byte
		if err := rows.Scan(&id, &number, &raw); err != nil {
			rows.Close()
			return quizCopies{}, err
		}
		var q map[string]any
		if err := json.Unmarshal(raw, &q); err != nil {
			rows.Close()
			return quizCopies{}, err
		}
		byID[id], numbers[id] = q, number
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return quizCopies{}, err
	}
	var named, films []string
	for _, q := range byID {
		named = append(named, questions.AssetIDs(q)...)
		films = append(films, questionFilmIDs(q)...)
	}
	limits, err := s.PayerPlanLimits(ctx, actorID)
	if err != nil {
		return quizCopies{}, err
	}
	// Each named image the caller can copy, by the bank question it belongs
	// to, and those over their plan's cap for its purpose.
	present, large := map[string]string{}, map[string]DroppedAsset{}
	rows, err = s.pool.Query(ctx, `SELECT id, bank_question_id, purpose, size_bytes, name FROM editor_assets
		WHERE id=ANY($1::text[]) AND status='ready' AND bank_question_id IS NOT NULL`, named)
	if err != nil {
		return quizCopies{}, err
	}
	for rows.Next() {
		var assetID, questionID, purpose, name string
		var size int64
		if err := rows.Scan(&assetID, &questionID, &purpose, &size, &name); err != nil {
			rows.Close()
			return quizCopies{}, err
		}
		if limit := limits.EditorAssetBytes(purpose); size > limit {
			large[assetID] = DroppedAsset{LimitBytes: limit, Name: name}
		} else {
			present[assetID] = questionID
		}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return quizCopies{}, err
	}
	// Each film's bank question. One already in the workspace will do, hidden
	// from members or not (Epo 2026-12-23, "Use the hidden one").
	owners := map[string]string{}
	plan, err := s.planFilms(ctx, s.pool, limits, filmTarget{workspaceID: workspaceID, ownerID: actorID}, films,
		func(f linkedFilm) (bool, error) {
			owners[f.id] = f.bankQuestionID
			return f.bankQuestionID != "", nil
		})
	if err != nil {
		return quizCopies{}, err
	}
	maps.Copy(plan.over, large)
	var picked []map[string]any
	var from []string
	var leftOut []DroppedAsset
	used := map[string]bool{}
	for _, id := range questionIDs {
		q, ok := byID[id]
		if !ok {
			return quizCopies{}, ErrNotFound
		}
		trial := cloneQuestion(q)
		lost, whole := plan.losses(trial, id, func(asset string) bool { return present[asset] == id },
			func(film string) bool { return owners[film] == id })
		if !whole {
			leftOut = append(leftOut, questionLeftOut(id, numbers[id], lost)...)
			continue
		}
		for _, film := range questionFilmIDs(trial) {
			used[plan.links[film]] = true
		}
		picked, from = append(picked, q), append(from, id)
	}
	if len(picked) == 0 {
		return quizCopies{}, &EmptiedQuestionsError{Dropped: leftOut}
	}
	out, err := copyQuestions(picked, from, present, false, false)
	if err != nil {
		return quizCopies{}, err
	}
	for i, d := range out.dropped {
		out.dropped[i] = plan.lost(d.QuestionID, d.AssetID)
	}
	out.from, out.dropped = from, append(leftOut, out.dropped...)
	out.linkFilms(plan, from, func(question, film string) bool { return owners[film] == question })
	// A film only a question left out shows is not copied.
	maps.DeleteFunc(plan.links, func(_, link string) bool { return !used[link] })
	out.films = slices.DeleteFunc(plan.copies, func(id string) bool { return plan.links[id] == "" })
	return out, nil
}

// losses takes out of q, question id, each image kept refuses and each film
// the plan leaves out or owned (nil for any) refuses, and answers them, and
// whether every part still holds something.
func (p filmPlan) losses(q map[string]any, id string, kept func(asset string) bool, owned func(film string) bool) (lost []DroppedAsset, whole bool) {
	keep := map[string]string{}
	for _, assetID := range questions.AssetIDs(q) {
		if keep[assetID] = assetID; !kept(assetID) {
			keep[assetID] = ""
			lost = append(lost, p.lost(id, assetID))
		}
	}
	whole = questions.RewriteAssetIDs(q, keep)
	whole = materialdoc.LinkQuestionFilms(q, func(film string) string {
		if p.links[film] == "" || owned != nil && !owned(film) {
			lost = append(lost, p.lost(id, film))
			return ""
		}
		return film
	}) && whole
	return lost, whole
}

// linkFilms links each copied question, copied from from[i], to what plan made
// of its films, leaving out one owned (nil for any) refuses.
func (c *quizCopies) linkFilms(plan filmPlan, from []string, owned func(question, film string) bool) {
	for i, q := range c.questions {
		materialdoc.LinkQuestionFilms(q, func(id string) string {
			if plan.links[id] == "" || owned != nil && !owned(from[i], id) {
				c.dropped = append(c.dropped, plan.lost(from[i], id))
				return ""
			}
			return plan.links[id]
		})
	}
	c.films, c.filmLinks = plan.copies, plan.links
}

// copyQuestions rewrites questions for a new quiz: each gets fresh question and
// part ids, and each image still there (present: image id -> the bank
// question or quiz holding it, which must be its question's owners[i]) is
// named by the copy copyQuizAssetsTx makes. An image no longer there is
// dropped, as a re-save drops it (Epo 2026-11-14); a part left with nothing in
// it refuses the copy (the callers name such questions first, losses).
// keepTopics keeps each question's topics. A whole quiz's copy (fromQuiz) holds what the quiz holds,
// a merge's overflow included, within its bounds (QuizBounds); picked bank
// questions are an add, each question and the quiz at the caps an editor stops
// at (Written, QuizCaps, Epo 2026-11-22).
func copyQuestions(qs []map[string]any, owners []string, present map[string]string, keepTopics, fromQuiz bool) (quizCopies, error) {
	out := quizCopies{
		questions: make([]map[string]any, 0, len(qs)),
		sources:   qs,
		assets:    map[string]string{},
		owners:    map[string]string{},
		fromQuiz:  fromQuiz,
	}
	for i, q := range qs {
		q = cloneQuestion(q)
		q["id"] = uuid.NewString()
		if !keepTopics {
			delete(q, "topicIds")
		}
		parts, _ := q["parts"].([]any)
		for _, raw := range parts {
			raw.(map[string]any)["id"] = uuid.NewString()
		}
		for _, assetID := range questions.AssetIDs(q) {
			switch {
			case present[assetID] != owners[i]:
				out.dropped = append(out.dropped, DroppedAsset{QuestionID: owners[i], AssetID: assetID})
			case out.assets[assetID] == "":
				out.owners[assetID] = owners[i]
				out.assets[assetID] = copiedAssetID(assetID)
			}
		}
		if !questions.RewriteAssetIDs(q, out.assets) {
			return quizCopies{}, ErrBankQuestionAssets
		}
		if !fromQuiz {
			if err := questions.Validate(q, questions.Policy{Written: true}); err != nil {
				return quizCopies{}, fmt.Errorf("%w: %v", materialdoc.ErrInvalid, err)
			}
		}
		out.questions = append(out.questions, q)
	}
	within := questions.QuizCaps
	if fromQuiz {
		within = questions.QuizBounds
	}
	if err := within(out.questions); err != nil {
		return quizCopies{}, fmt.Errorf("%w: %v", materialdoc.ErrInvalid, err)
	}
	return out, nil
}

// copyQuizAssetsTx makes the copies' images the quiz material's own, under ids
// copyQuestions chose, charged to the caller after the storage gate. Call it
// after the material's locks.
func (s *Store) copyQuizAssetsTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID, materialID string, picked quizCopies) error {
	if len(picked.assets) == 0 {
		return nil
	}
	limits, err := s.PayerPlanLimits(ctx, actorID)
	if err != nil {
		return err
	}
	sourceIDs := make([]string, 0, len(picked.assets))
	for sourceID := range picked.assets {
		sourceIDs = append(sourceIDs, sourceID)
	}
	// Share-locking the sources holds off their deletion, so each copied
	// path still has a blob reference when the copies add theirs. One
	// deleted since it was read refuses the copy, to be tried again.
	rows, err := tx.Query(ctx, `SELECT `+editorAssetCols+` FROM editor_assets
		WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE`, sourceIDs)
	if err != nil {
		return err
	}
	sources, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (EditorAsset, error) { return scanEditorAsset(row) })
	if err != nil {
		return err
	}
	if len(sources) != len(picked.assets) {
		return ErrBankQuestionAssets
	}
	var paths []string
	var bytes int64
	for _, asset := range sources {
		owner := asset.BankQuestionID
		if picked.fromQuiz {
			owner = asset.MaterialID
		}
		if owner != picked.owners[asset.ID] || asset.Status != "ready" || asset.Trashed ||
			asset.SizeBytes > limits.EditorAssetBytes(asset.Purpose) {
			return ErrBankQuestionAssets
		}
		paths = append(paths, asset.ObjectPath)
		bytes += asset.SizeBytes
	}
	if err := lockCloneBlobPathsTx(ctx, tx, paths); err != nil {
		return err
	}
	if err := s.gateStorageTx(ctx, tx, actorID, bytes); err != nil {
		return err
	}
	for _, asset := range sources {
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path,
			 content_type, size_bytes, status, etag, completed_at, thumbnail_key, thumbnail_bytes, board)
			VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,'ready',$10,now(),
			 (SELECT thumbnail_key FROM editor_assets WHERE id=$11),
			 (SELECT COALESCE(sum(thumbnail_bytes), 0) FROM editor_assets WHERE id=$11),
			 (SELECT board FROM editor_assets WHERE id=$11))`,
			picked.assets[asset.ID], nullStr(workspaceID), materialID, actorID, asset.Name, asset.Purpose,
			asset.ObjectPath, asset.ContentType, asset.SizeBytes, nullStr(asset.ETag), asset.ID); err != nil {
			return err
		}
	}
	return nil
}

// cloneQuestion deep-copies a decoded question so its ids can change.
func cloneQuestion(q map[string]any) map[string]any {
	raw, _ := json.Marshal(q)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	return out
}
