package mcpserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// The question bank tools (todo-question-banks-mcp.md §3): browse_bank,
// save_bank, copy_bank_questions and save_questions with bank_id, over the
// item bank routes as the user. A bank sits in no workspace, so its reads log
// nothing and its writes log a row outside workspaces (item item_bank), but a
// create shared with a workspace.

// The bank roles, as the routes answer them.
const (
	bankOwner  = "owner"
	bankEditor = "editor"
)

// bankRoleNote is what each role may do, for the refusals that name it.
const bankRoleNote = "browse_bank's role says what they may do (owner: everything; editor: add, change and remove questions; viewer: read and copy)"

type bankOwnerRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type bankShareRow struct {
	WorkspaceID string `json:"workspace_id"`
	Name        string `json:"name"`
	Role        string `json:"role" jsonschema:"What the workspace's owner and editors may do: editor or viewer"`
}

type bankRow struct {
	ID            string         `json:"id"`
	Name          string         `json:"name" jsonschema:"My bank for the user's default bank, <owner>’s bank for another's"`
	IsDefault     bool           `json:"is_default"`
	Description   string         `json:"description"`
	Role          string         `json:"role" jsonschema:"owner: everything; editor: add, change and remove questions; viewer: read and copy"`
	Privacy       string         `json:"privacy" jsonschema:"private, link or public"`
	QuestionCount int            `json:"question_count"`
	Owner         bankOwnerRef   `json:"owner"`
	ByYou         bool           `json:"by_you" jsonschema:"The user owns it"`
	UpdatedAt     time.Time      `json:"updated_at"`
	URL           string         `json:"url"`
	PublicOnly    bool           `json:"public_only,omitempty" jsonschema:"The user reaches it only because it is public"`
	Shares        []bankShareRow `json:"shares,omitempty" jsonschema:"The workspaces it is shared with; its owner only"`
	WorkspaceRole string         `json:"workspace_role,omitempty" jsonschema:"With workspace_id: what that workspace's owner and editors may do with it"`
}

// bankName is a bank's name as the app shows it: a default bank, which has
// none, is My bank to its owner and <owner>’s bank to anyone else.
func bankName(name string, isDefault, mine bool, owner string) string {
	switch {
	case !isDefault:
		return name
	case mine:
		return "My bank"
	}
	return owner + "’s bank"
}

func (t *tools) bankURL(id string) string {
	return t.itemURL("question-banks", id)
}

// bankRowOf is a route's bank as browse_bank lists it, without its signed
// share link (D7) or cover.
func (t *tools) bankRowOf(b store.ItemBank) bankRow {
	mine := b.Role == store.BankOwner
	row := bankRow{
		ID: b.ID, Name: bankName(b.Name, b.IsDefault, mine, b.Owner.Name), IsDefault: b.IsDefault,
		Description: b.Description, Role: string(b.Role), Privacy: string(b.Privacy), QuestionCount: b.Count,
		Owner: bankOwnerRef{ID: b.Owner.ID, Name: b.Owner.Name}, ByYou: mine, UpdatedAt: b.UpdatedAt,
		URL: t.bankURL(b.ID), PublicOnly: b.PublicOnly, WorkspaceRole: string(b.WorkspaceRole),
	}
	for _, share := range b.Shares {
		row.Shares = append(row.Shares, bankShareRow{WorkspaceID: share.WorkspaceID, Name: share.Name, Role: string(share.Role)})
	}
	return row
}

// readBank reads a bank the user reaches (GET /api/item-banks/{id}).
func (t *tools) readBank(ctx context.Context, c *call, id string) (store.ItemBank, error) {
	var bank store.ItemBank
	err := t.get(ctx, c, pathOf("item-banks", id), nil, &bank)
	return bank, err
}

// canEditBank is whether role may change a bank's questions.
func canEditBank(role store.ItemBankRole) bool {
	return role == store.BankOwner || role == store.BankEditor
}

// cutCursor is a list's cursor after a page the result budget cut: the
// route's page again (its cursor, empty for the first) with the same limit,
// past the rows shown. A route's own cursor holds no ':' (base64url).
type cutCursor struct {
	route string
	shown int
	limit int
}

func (k cutCursor) String() string {
	return k.route + ":" + strconv.Itoa(k.shown) + ":" + strconv.Itoa(k.limit)
}

// readCursor reads a list cursor: a route's own, or a cut one. A cut one
// carries its page's limit (0: the route's default, explore's when left out),
// and a call that also gives another is refused, since a different limit is a
// different route page.
func readCursor(cursor string, limit, fallback int) (cutCursor, error) {
	const most = 50 // both lists' limit
	route, rest, cut := strings.Cut(cursor, ":")
	if !cut {
		return cutCursor{route: cursor, limit: cmpLimit(limit, fallback)}, nil
	}
	shownText, limitText, ok := strings.Cut(rest, ":")
	shown, err1 := strconv.Atoi(shownText)
	pageLimit, err2 := strconv.Atoi(limitText)
	if !ok || err1 != nil || err2 != nil || shown < 1 || pageLimit < 0 || pageLimit > most {
		return cutCursor{}, refusal("the cursor is not one this list gave")
	}
	switch {
	case limit != 0 && pageLimit == 0:
		return cutCursor{}, refusal("this cursor goes without limit, as the page it continues")
	case limit != 0 && limit != pageLimit:
		return cutCursor{}, refusal(fmt.Sprintf("this cursor goes with limit %d, as the page it continues", pageLimit))
	}
	return cutCursor{route: route, shown: shown, limit: pageLimit}, nil
}

func cmpLimit(limit, fallback int) int {
	if limit == 0 {
		return fallback
	}
	return limit
}

type browseBankIn struct {
	WorkspaceID string   `json:"workspace_id,omitempty"`
	BankID      string   `json:"bank_id,omitempty"`
	Query       string   `json:"query,omitempty"`
	Tags        []string `json:"tags,omitempty"`
	Order       string   `json:"order,omitempty"`
	QuestionIDs []string `json:"question_ids,omitempty"`
	Limit       int      `json:"limit,omitempty"`
	Cursor      string   `json:"cursor,omitempty"`
}

type browseBankOut struct {
	Banks      *[]bankRow        `json:"banks,omitempty" jsonschema:"Without bank_id: the banks"`
	Bank       *bankRow          `json:"bank,omitempty" jsonschema:"With bank_id: the bank"`
	Tags       *[]bankTag        `json:"tags,omitempty" jsonschema:"With bank_id and no cursor: every tag its questions hold"`
	TagsCut    bool              `json:"tags_cut,omitempty" jsonschema:"The tags were too many for one result"`
	Questions  *[]map[string]any `json:"questions,omitempty" jsonschema:"With bank_id: questions in the stored format fetch returns for a quiz, id the bank question's, with tags, created_at and updated_at; one too large alone is {id, cut: true, json}"`
	Total      *int              `json:"total,omitempty" jsonschema:"With bank_id: the questions the filter matches, across pages"`
	NextCursor string            `json:"next_cursor,omitempty" jsonschema:"Pass as cursor, with the same arguments, for the rest"`
}

type bankTag struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
}

// quizCopyMax is the most bank questions one copy puts into a quiz, the
// routes' maxItems (fieldlimits.QuizParts: every question holds a part).
const quizCopyMax = 150

// bankQuestionsDefault is browse_bank's page when limit is left out (§7.2).
const bankQuestionsDefault = 20

// browseBank lists the user's banks or a workspace's, or reads one bank, its
// tags and its questions (§3.1). Keys are always there: every reader of a
// bank sees them, as in the app.
func (t *tools) browseBank(ctx context.Context, c *call, in browseBankIn) (browseBankOut, error) {
	if in.BankID == "" {
		if in.Query != "" || len(in.Tags) > 0 || in.Order != "" || len(in.QuestionIDs) > 0 || in.Limit != 0 {
			return browseBankOut{}, refusal("query, tags, order, question_ids and limit go with bank_id")
		}
		return t.listBanks(ctx, c, in)
	}
	if in.WorkspaceID != "" {
		return browseBankOut{}, refusal("workspace_id lists a workspace's banks, without bank_id")
	}
	if len(in.QuestionIDs) > 0 && (in.Query != "" || len(in.Tags) > 0 || in.Order != "" || in.Limit != 0 || in.Cursor != "") {
		return browseBankOut{}, refusal("question_ids reads those questions whole, without query, tags, order, limit or cursor")
	}
	bank, err := t.readBank(ctx, c, in.BankID)
	if err != nil {
		return browseBankOut{}, err
	}
	row := t.bankRowOf(bank)
	out := browseBankOut{Bank: &row}
	if len(in.QuestionIDs) > 0 {
		var page store.ItemBankPage
		if err := t.get(ctx, c, pathOf("item-banks", in.BankID, "questions"),
			url.Values{"ids": {strings.Join(in.QuestionIDs, ",")}}, &page); err != nil {
			return browseBankOut{}, err
		}
		rows := bankQuestionRows(page.Items, resultBudget-size(out)-256)
		out.Questions, out.Total = &rows, &page.Total
		if size(out) > resultBudget {
			return browseBankOut{}, refusal("the result is over 16,000 tokens: name fewer question_ids")
		}
		return out, nil
	}
	page, err := readCursor(in.Cursor, in.Limit, bankQuestionsDefault)
	if err != nil {
		return browseBankOut{}, err
	}
	if in.Cursor == "" {
		var tags struct {
			Tags []bankTag `json:"tags"`
		}
		if err := t.get(ctx, c, pathOf("item-banks", in.BankID, "tags"), nil, &tags); err != nil {
			return browseBankOut{}, err
		}
		// The tags take at most half the result, cut to fit.
		kept, next, _ := pageRows(tags.Tags, "", resultBudget/2, size)
		out.Tags, out.TagsCut = &kept, next != ""
	}
	query := url.Values{"limit": {strconv.Itoa(page.limit)}}
	if in.Query != "" {
		query.Set("q", in.Query)
	}
	if len(in.Tags) > 0 {
		query.Set("tags", strings.Join(in.Tags, ","))
	}
	if in.Order == "oldest" {
		query.Set("ascending", "true")
	}
	if page.route != "" {
		query.Set("cursor", page.route)
	}
	var listed store.ItemBankPage
	if err := t.get(ctx, c, pathOf("item-banks", in.BankID, "questions"), query, &listed); err != nil {
		return browseBankOut{}, err
	}
	if page.shown > len(listed.Items) {
		return browseBankOut{}, refusal("the cursor is not one this list gave")
	}
	rest := listed.Items[page.shown:]
	out.Total = &listed.Total
	room := resultBudget - size(out) - 256
	rows := bankQuestionRows(rest, room)
	shown, _, _ := pageRows(rows, "", room, size)
	out.Questions = &shown
	switch {
	case len(shown) < len(rest):
		out.NextCursor = cutCursor{route: page.route, shown: page.shown + len(shown), limit: page.limit}.String()
	default:
		out.NextCursor = listed.NextCursor
	}
	return out, nil
}

// listBanks is browse_bank without bank_id: every bank the user reaches, or
// those shared with a workspace, paged by offset.
func (t *tools) listBanks(ctx context.Context, c *call, in browseBankIn) (browseBankOut, error) {
	path := "/api/item-banks"
	if in.WorkspaceID != "" {
		path = pathOf("workspaces", in.WorkspaceID, "item-banks")
	}
	var listed struct {
		Items []store.ItemBank `json:"items"`
	}
	if err := t.get(ctx, c, path, nil, &listed); err != nil {
		return browseBankOut{}, err
	}
	rows := make([]bankRow, len(listed.Items))
	for i, bank := range listed.Items {
		rows[i] = t.bankRowOf(bank)
	}
	page, next, err := pageRows(rows, in.Cursor, resultBudget-256, size)
	if err != nil {
		return browseBankOut{}, err
	}
	return browseBankOut{Banks: &page, NextCursor: next}, nil
}

// bankQuestionRows flattens bank questions as browse_bank returns them: the
// stored question with its id the bank question's, its tags and dates. One
// whose JSON alone is over room becomes the pipeline's quiz stub (mcp.py
// _fit_item): its id with the start of that JSON, marked cut.
func bankQuestionRows(items []store.ItemBankQuestion, room int) []map[string]any {
	rows := make([]map[string]any, len(items))
	for i, item := range items {
		row := map[string]any{}
		for k, v := range item.Question {
			row[k] = v
		}
		row["id"], row["tags"], row["created_at"], row["updated_at"] = item.ID, item.Tags, item.CreatedAt, item.UpdatedAt
		rows[i] = fitBankQuestion(row, room)
	}
	return rows
}

// fitBankQuestion is a question whole, or when its JSON alone is over room its
// id with the start of that JSON, marked cut.
func fitBankQuestion(row map[string]any, room int) map[string]any {
	raw, _ := json.Marshal(row)
	if len(raw) <= room {
		return row
	}
	text := []rune(string(raw))
	n := len(text)
	stub := map[string]any{"id": row["id"], "cut": true, "json": string(text)}
	for size(stub) > room && n > 0 {
		n = n * room / size(stub) * 9 / 10
		stub["json"] = string(text[:n])
	}
	return stub
}

// imageDropped is an image or film a bank write or copy left out (§3.3, Epo
// 2026-11-18: no silent deletes).
type imageDropped struct {
	QuestionID      string `json:"question_id,omitempty" jsonschema:"The question written, or for a copy the question copied; absent for what copy_item left out while keeping its question, if any"`
	AssetID         string `json:"asset_id" jsonschema:"The image's id, or a film's file id"`
	LimitBytes      int64  `json:"limit_bytes,omitempty" jsonschema:"Set for one over the user's plan's size for its kind, which this is; absent for one that is gone, unfinished or not the user's to open"`
	Name            string `json:"name,omitempty" jsonschema:"Its file name, with limit_bytes"`
	QuestionLeftOut bool   `json:"question_left_out,omitempty" jsonschema:"The question was not copied: a part of it held nothing else"`
}

func droppedImages(dropped []store.DroppedAsset) []imageDropped {
	var out []imageDropped
	for _, d := range dropped {
		out = append(out, imageDropped{QuestionID: d.QuestionID, AssetID: d.AssetID, LimitBytes: d.LimitBytes, Name: d.Name, QuestionLeftOut: d.Number > 0})
	}
	return out
}

func bankItem(id string) store.MCPItem {
	return store.MCPItem{Kind: store.MCPItemBank, ID: id}
}

type saveBankIn struct {
	BankID            string   `json:"bank_id,omitempty"`
	Name              *string  `json:"name,omitempty"`
	Description       *string  `json:"description,omitempty"`
	WorkspaceID       string   `json:"workspace_id,omitempty"`
	RemoveQuestionIDs []string `json:"remove_question_ids,omitempty"`
}

// aim names the bank changed, or the workspace a new bank is shared with.
func (in saveBankIn) aim(context.Context, Store) store.MCPWrite {
	if in.BankID == "" {
		return store.MCPWrite{WorkspaceID: in.WorkspaceID}
	}
	return store.MCPWrite{Item: bankItem(in.BankID)}
}

type saveBankOut struct {
	Bank    *bankRow `json:"bank,omitempty" jsonschema:"As browse_bank lists it; left out when it could not be read after a removal"`
	Created bool     `json:"created"`
	Removed []string `json:"removed,omitempty" jsonschema:"The bank question ids removed"`
}

// saveBank creates a bank, or renames or describes one, or removes questions
// from one (§3.2). Deleting a whole bank, sharing, privacy and covers stay in
// Capy (D7, decision 2).
// failedWrite is a bank write's failure, not a refusal, with what it says
// landed (Epo 2026-12-07, "say whether anything is saved or not"): nothing,
// or what was saved before it, and that the failed step's own outcome is not
// known. bind puts it in the failure's text.
type failedWrite struct {
	said string
	err  error
}

func (f *failedWrite) Error() string { return f.err.Error() }
func (f *failedWrite) Unwrap() error { return f.err }

// failed is err saying said, unless it is a refusal, which says its own.
func failed(err error, said string) error {
	if err == nil || refused(err) {
		return err
	}
	return &failedWrite{said: said, err: err}
}

// bankNow follows a failure whose outcome is not known.
const bankNow = "browse_bank shows the bank as it is now"

func (t *tools) saveBank(ctx context.Context, c *call, in saveBankIn) (saveBankOut, error) {
	changes := in.Name != nil || in.Description != nil
	switch {
	case in.BankID == "" && in.Name == nil:
		return saveBankOut{}, refusal("name is required to create a bank")
	case in.BankID == "" && len(in.RemoveQuestionIDs) > 0:
		return saveBankOut{}, refusal("remove_question_ids goes with bank_id")
	case in.BankID != "" && in.WorkspaceID != "":
		return saveBankOut{}, refusal("workspace_id goes with a new bank only")
	case in.BankID != "" && changes && len(in.RemoveQuestionIDs) > 0:
		return saveBankOut{}, refusal("change name and description in one call and remove questions in another")
	case in.BankID != "" && !changes && len(in.RemoveQuestionIDs) == 0:
		return saveBankOut{}, refusal("give name, description or remove_question_ids")
	}
	if in.BankID == "" {
		// The route takes a description always; left out, the bank has none,
		// as the app's New bank sends an empty one.
		body := map[string]any{"name": *in.Name, "description": ""}
		if in.Description != nil {
			body["description"] = *in.Description
		}
		if in.WorkspaceID != "" {
			body["workspaceId"] = in.WorkspaceID
		}
		var bank store.ItemBank
		if err := t.send(ctx, c, http.MethodPost, "/api/item-banks", nil, body, &bank); err != nil {
			return saveBankOut{}, failed(err, "whether the bank was made is not known; browse_bank lists the user's banks")
		}
		c.wrote("create_bank", in.WorkspaceID, bankItem(bank.ID))
		row := t.bankRowOf(bank)
		return saveBankOut{Bank: &row, Created: true}, nil
	}
	bank, err := t.readBank(ctx, c, in.BankID)
	if err != nil {
		return saveBankOut{}, failed(err, "nothing was changed")
	}
	if changes {
		if bank.Role != store.BankOwner {
			return saveBankOut{}, refusal("The user can read bank " + in.BankID + " but only its owner can rename or describe it.")
		}
		if in.Name != nil && bank.IsDefault {
			return saveBankOut{}, refusal("Bank " + in.BankID + " is the user's My bank, which keeps its name, so nothing was changed.")
		}
		body := map[string]any{}
		if in.Name != nil {
			body["name"] = *in.Name
		}
		if in.Description != nil {
			body["description"] = *in.Description
		}
		if err := t.send(ctx, c, http.MethodPatch, pathOf("item-banks", in.BankID), nil, body, &bank); err != nil {
			return saveBankOut{}, failed(err, "whether the change was saved is not known; "+bankNow)
		}
		c.wrote("update_bank", "", bankItem(in.BankID))
		row := t.bankRowOf(bank)
		return saveBankOut{Bank: &row}, nil
	}
	if !canEditBank(bank.Role) {
		return saveBankOut{}, refusal("The user can read bank " + in.BankID + " but not change its questions: " + bankRoleNote + ".")
	}
	removed := []string{}
	for _, id := range in.RemoveQuestionIDs {
		if err := t.send(ctx, c, http.MethodDelete, pathOf("item-banks", in.BankID, "questions", id), nil, nil, nil); err != nil {
			switch {
			case !refused(err):
				said := "whether " + id + " was removed is not known"
				if len(removed) > 0 {
					said = "removed " + strings.Join(removed, ", ") + " for good; " + said
				}
				if len(removed)+1 < len(in.RemoveQuestionIDs) {
					said += ", and the rest stay"
				}
				return saveBankOut{}, failed(err, said+"; "+bankNow)
			case len(removed) > 0:
				return saveBankOut{}, refusal(fmt.Sprintf("removed %s for good; %s was refused, so it and the rest stay: %v",
					strings.Join(removed, ", "), id, err))
			}
			return saveBankOut{}, err
		}
		removed = append(removed, id)
		c.wrote("remove_bank_questions", "", bankItem(in.BankID))
	}
	// Every removal landed: a read after them that fails (the bank unshared
	// meanwhile) leaves the bank out rather than hide them.
	if bank, err = t.readBank(ctx, c, in.BankID); err != nil {
		return saveBankOut{Removed: removed}, nil
	}
	row := t.bankRowOf(bank)
	return saveBankOut{Bank: &row, Removed: removed}, nil
}

// saveQuestions is save_questions: with bank_id it writes a bank's questions
// here (saveBankQuestions); every other call goes to the retrieval service as
// before, so its quiz path and the chat's tools stay as they are (D17), once
// the canvases it draws are stored as the quiz's (drawQuiz).
func (t *tools) saveQuestions(entry agenttools.MCPEntry) handler[map[string]any, any] {
	pipeline := t.pipelineTool(entry)
	return func(ctx context.Context, c *call, args map[string]any) (any, error) {
		bankID, _ := args["bank_id"].(string)
		if _, named := args["bank_id"]; !named {
			raw, _ := args["questions"].([]any)
			drawings, err := takeDrawings(raw)
			if err != nil {
				return nil, err
			}
			if len(drawings) == 0 {
				return pipeline(ctx, c, args)
			}
			if err := t.drawQuiz(ctx, c, args, drawings); err != nil {
				return nil, err
			}
			result, err := pipeline(ctx, c, args)
			if refused(err) {
				quizID, _ := args["quiz_id"].(string)
				t.dropQuizDrawn(ctx, c, quizID, drawings)
			}
			return result, err
		}
		if bankID == "" {
			return nil, refusal("bank_id names a bank from browse_bank")
		}
		return t.saveBankQuestions(ctx, c, bankID, args)
	}
}

type savedBankQuestion struct {
	ID       string `json:"id" jsonschema:"The bank question's id"`
	Replaced bool   `json:"replaced" jsonschema:"It replaced a question of the bank; otherwise it was added"`
}

type saveBankQuestionsOut struct {
	BankID        string              `json:"bank_id"`
	URL           string              `json:"url"`
	Questions     []savedBankQuestion `json:"questions" jsonschema:"In the order sent"`
	ImagesDropped []imageDropped      `json:"images_dropped,omitempty" jsonschema:"Images and films left out: the user cannot open them, they are unfinished, a cover, an image over their plan's image size, or neither"`
}

// saved names the questions saved so far, and what they left out, for
// a write that stops partway.
func (o saveBankQuestionsOut) saved() string {
	ids := make([]string, len(o.Questions))
	for i, q := range o.Questions {
		ids[i] = q.ID
	}
	said := strings.Join(ids, ", ")
	if len(o.ImagesDropped) > 0 {
		left := make([]string, len(o.ImagesDropped))
		for i, d := range o.ImagesDropped {
			left[i] = d.AssetID + " from " + d.QuestionID
		}
		said += " (images left out: " + strings.Join(left, ", ") + ")"
	}
	return said
}

// bankQuestion is one question of a bank write, as checked before the first
// write.
type bankQuestion struct {
	question map[string]any
	tags     []string
	tagsSent bool
	replaces bool
}

// saveBankQuestions writes a bank's questions (§3.3): a question whose id is
// one of the bank's replaces it (PUT), every other is added (POST). Every
// question is checked first (the role, the format, the tags, D33 on its
// images and its drawings' images), so a format error leaves nothing
// written; the writes then go one
// at a time, and a refusal partway says what landed.
func (t *tools) saveBankQuestions(ctx context.Context, c *call, bankID string, args map[string]any) (any, error) {
	for _, key := range []string{"quiz_id", "title", "workspace_id", "topic_id", "after_question_id"} {
		if _, ok := args[key]; ok {
			return nil, refusal("bank_id goes without quiz_id, title, workspace_id, topic_id or after_question_id")
		}
	}
	c.aim = &store.MCPWrite{Item: bankItem(bankID)}
	raw, _ := args["questions"].([]any)
	if len(raw) == 0 {
		return nil, refusal("questions lists at least one question")
	}
	bank, err := t.readBank(ctx, c, bankID)
	if err != nil {
		return nil, failed(err, "nothing was saved")
	}
	if !canEditBank(bank.Role) {
		return nil, refusal("The user can read bank " + bankID + " but not change its questions: " + bankRoleNote + ".")
	}
	drawings, err := takeDrawings(raw)
	if err != nil {
		return nil, err
	}
	picked := make([]bankQuestion, len(raw))
	var named, assets, films []string
	for i, item := range raw {
		q, err := checkBankQuestion(item, i)
		if err != nil {
			return nil, refusal(fmt.Sprintf("%v; nothing was saved", err))
		}
		picked[i] = q
		if id, _ := q.question["id"].(string); strings.HasPrefix(id, "bq_") && !strings.Contains(id, ",") {
			named = append(named, id)
		}
		assets = append(assets, questions.AssetIDs(q.question)...)
		materialdoc.QuestionFilms(q.question, func(id string) string {
			films = append(films, id)
			return id
		})
	}
	// A drawing's images reach the bank too: its ops' and its block's sent
	// pictures, which a new drawing's block (no board yet) keeps out of
	// AssetIDs.
	for _, d := range drawings {
		assets = append(assets, d.imageIDs()...)
	}
	if err := t.heldBackAssets(ctx, c, assets, films); err != nil {
		return nil, failed(err, "nothing was saved")
	}
	// Which of the named ids are the bank's, and their tags, for a replace
	// that leaves its tags out (decision 7: they are kept).
	held := map[string][]string{}
	if len(named) > 0 {
		var page store.ItemBankPage
		if err := t.get(ctx, c, pathOf("item-banks", bankID, "questions"),
			url.Values{"ids": {strings.Join(slices.Compact(slices.Sorted(slices.Values(named))), ",")}}, &page); err != nil {
			return nil, failed(err, "nothing was saved")
		}
		for _, item := range page.Items {
			held[item.ID] = item.Tags
		}
	}
	// A drawing changes the board of the question it replaces, and only that.
	// Its pictures are the question's own or images the user reads, which the
	// write copies in as its images (P8).
	own := func(question int, asset store.EditorAsset) bool {
		id, _ := picked[question].question["id"].(string)
		_, replaces := held[id]
		return replaces && asset.BankQuestionID == id
	}
	err = t.drawCanvases(ctx, c, drawings, drawRules{
		own: own,
		picture: func(ctx context.Context, question int, asset store.EditorAsset) bool {
			return own(question, asset) || t.get(ctx, c, pathOf("editor-assets", asset.ID, "resolve"), nil, nil) == nil
		},
		refused: "is not an image the user can open",
	})
	if err != nil {
		return nil, err
	}
	out := saveBankQuestionsOut{BankID: bankID, URL: t.bankURL(bankID), Questions: []savedBankQuestion{}}
	for i, q := range picked {
		id, _ := q.question["id"].(string)
		tags, replaces := held[id]
		if q.tagsSent || !replaces {
			tags = q.tags
		}
		method, path := http.MethodPost, pathOf("item-banks", bankID, "questions")
		if replaces {
			method, path = http.MethodPut, pathOf("item-banks", bankID, "questions", id)
		}
		var saved struct {
			ID            string               `json:"id"`
			DroppedAssets []store.DroppedAsset `json:"droppedAssets"`
		}
		drawn := slices.DeleteFunc(slices.Clone(drawings), func(d *drawing) bool { return d.question != i })
		if err := t.putDrawn(ctx, drawn); err != nil {
			said := fmt.Sprintf("question %d's canvases could not be stored, so it and the rest were not saved", i+1)
			if len(out.Questions) > 0 {
				said = "saved " + out.saved() + "; " + said
			}
			return nil, failed(err, said)
		}
		write := store.WithDrawnAssets(ctx, drawnAssets(drawn))
		if err := t.send(write, c, method, path, nil, map[string]any{"question": q.question, "tags": tags}, &saved); err != nil {
			if refused(err) {
				t.dropDrawn(ctx, drawn)
			}
			switch {
			case !refused(err):
				said := fmt.Sprintf("whether questions[%d] was saved is not known", i)
				if len(out.Questions) > 0 {
					said = "saved " + out.saved() + "; " + said
				}
				if i+1 < len(picked) {
					said += ", and the rest were not saved"
				}
				return nil, failed(err, said+"; "+bankNow)
			case len(out.Questions) > 0:
				return nil, refusal(fmt.Sprintf("saved %s; questions[%d] was refused, so it and the rest were not saved: %v",
					out.saved(), i, err))
			}
			return nil, err
		}
		out.Questions = append(out.Questions, savedBankQuestion{ID: saved.ID, Replaced: replaces})
		out.ImagesDropped = append(out.ImagesDropped, droppedImages(saved.DroppedAssets)...)
		c.wrote("save_bank_questions", "", bankItem(bankID))
	}
	return out, nil
}

// checkBankQuestion is one question of a bank write as the route checks it,
// before anything is written: its tags (a list of text, cleaned as the route
// cleans them, store.CleanBankTags) and the browse_bank row's dates taken out,
// then the question format (a calculated template included, its part held to
// the template's first example as quiz writes are, Epo 2026-12-21) without
// the topics a bank drops. A refusal names
// the question once, as questions.Validate does: by its id, or else by its
// place in the write (i).
func checkBankQuestion(item any, i int) (bankQuestion, error) {
	src, ok := item.(map[string]any)
	if !ok {
		return bankQuestion{}, fmt.Errorf("questions[%d]: a question is an object", i)
	}
	id, _ := src["id"].(string)
	whose := fmt.Sprintf("questions[%d]: ", i)
	if id != "" {
		whose = "question " + id + ": "
	}
	q := bankQuestion{question: map[string]any{}, tags: []string{}}
	for k, v := range src {
		q.question[k] = v
	}
	if raw, sent := q.question["tags"]; sent {
		list, ok := raw.([]any)
		if !ok {
			return bankQuestion{}, errors.New(whose + "tags is a list of text")
		}
		texts := make([]string, len(list))
		for n, tag := range list {
			if texts[n], ok = tag.(string); !ok {
				return bankQuestion{}, errors.New(whose + "tags is a list of text")
			}
			// The route's TagValue bound, checked here so no write lands first.
			if utf8.RuneCountInString(texts[n]) > fieldlimits.TagValue {
				return bankQuestion{}, fmt.Errorf("%sa tag is at most %d characters", whose, fieldlimits.TagValue)
			}
		}
		tags, err := store.CleanBankTags(texts)
		if err != nil {
			return bankQuestion{}, errors.New(whose + err.Error())
		}
		q.tags, q.tagsSent = tags, true
	}
	for _, key := range []string{"tags", "created_at", "updated_at", "topicIds"} {
		delete(q.question, key)
	}
	err := questions.Validate(q.question, questions.Policy{})
	if err == nil {
		err = questions.CheckCalculatedParts(q.question)
	}
	if err != nil && id == "" {
		// Validate names a question by its id; this one has none.
		return bankQuestion{}, errors.New(whose + err.Error())
	}
	return q, err
}

// heldBackAssets refuses a bank write naming an image or film of what heldBack
// holds (D33): a graded quiz live for the user, whose images
// frozenAssetReadable and films AssignmentFilm open to its assignees, would
// otherwise reach a bank of theirs, where download_file serves the copy with
// nothing left to hold it back. An id that names neither is the route's to drop
// and report.
func (t *tools) heldBackAssets(ctx context.Context, c *call, ids, films []string) error {
	if len(films) > 0 {
		held, err := t.store.MCPHeldIDs(ctx, c.userID, films)
		if err != nil {
			return err
		}
		if len(held.Live) > 0 {
			return refusal("Film " + strings.Join(held.Live, ", ") + " is part of a graded quiz the user has not submitted yet, so it cannot be copied into a bank. Nothing was saved.")
		}
	}
	for _, id := range slices.Compact(slices.Sorted(slices.Values(ids))) {
		asset, err := t.store.GetEditorAsset(ctx, id)
		if errors.Is(err, store.ErrNotFound) {
			continue
		}
		if err != nil {
			return err
		}
		named := []string{}
		for _, owner := range []string{asset.MaterialID, asset.AssignmentID} {
			if owner != "" {
				named = append(named, owner)
			}
		}
		if len(named) == 0 {
			continue
		}
		held, err := t.store.MCPHeldIDs(ctx, c.userID, named)
		if err != nil {
			return err
		}
		if len(held.Live) > 0 {
			return refusal("Image " + id + " is part of a graded quiz the user has not submitted yet, so it cannot be copied into a bank. Nothing was saved.")
		}
		if len(held.Unreleased) > 0 {
			return refusal(unreleased + ": " + strings.Join(held.Unreleased, ", ") + ".")
		}
	}
	return nil
}

type copyBankIn struct {
	BankID       string   `json:"bank_id"`
	QuestionIDs  []string `json:"question_ids,omitempty"`
	TargetBankID string   `json:"target_bank_id,omitempty"`
	Move         bool     `json:"move,omitempty"`
	QuizID       string   `json:"quiz_id,omitempty"`
	WorkspaceID  string   `json:"workspace_id,omitempty"`
	QuizName     string   `json:"quiz_name,omitempty"`
	TopicID      string   `json:"topic_id,omitempty"`
	Duplicate    bool     `json:"duplicate,omitempty"`
	Name         string   `json:"name,omitempty"`
}

// aim names the copy's target: the bank, the quiz where it is, or the
// workspace a new quiz goes in; a duplicate's new bank has no id to name yet.
func (in copyBankIn) aim(ctx context.Context, s Store) store.MCPWrite {
	switch {
	case in.TargetBankID != "":
		return store.MCPWrite{Item: bankItem(in.TargetBankID)}
	case in.QuizID != "":
		return aimAt(ctx, s, store.MCPItem{Kind: store.MCPItemMaterial, ID: in.QuizID})
	}
	return store.MCPWrite{WorkspaceID: in.WorkspaceID}
}

type copyBankOut struct {
	Copied        int            `json:"copied"`
	TargetBankID  string         `json:"target_bank_id,omitempty"`
	Moved         bool           `json:"moved,omitempty" jsonschema:"The questions also left bank_id"`
	QuizID        string         `json:"quiz_id,omitempty"`
	WorkspaceID   string         `json:"workspace_id,omitempty"`
	TopicID       string         `json:"topic_id,omitempty"`
	Created       bool           `json:"created,omitempty" jsonschema:"A new quiz was made, hidden from members until shown"`
	QuestionIDs   []string       `json:"question_ids" jsonschema:"The copies' ids, in the order of question_ids, without a question left out (images_dropped); a duplicate's newest first, as browse_bank lists the new bank"`
	Bank          *bankRow       `json:"bank,omitempty" jsonschema:"With duplicate: the new bank"`
	ImagesDropped []imageDropped `json:"images_dropped,omitempty" jsonschema:"Images and films left out, by the bank question copied: the user cannot open them, they are unfinished, or they are over their plan's image or file size"`
}

// copyBankQuestions copies a bank's questions into another bank, the end of
// a quiz or a new quiz, or duplicates the whole bank (§3.4).
func (t *tools) copyBankQuestions(ctx context.Context, c *call, in copyBankIn) (copyBankOut, error) {
	targets := 0
	for _, given := range []bool{in.TargetBankID != "", in.QuizID != "", in.WorkspaceID != "" || in.QuizName != "", in.Duplicate} {
		if given {
			targets++
		}
	}
	switch {
	case targets != 1:
		return copyBankOut{}, refusal("give exactly one target: target_bank_id, quiz_id, workspace_id with quiz_name, or duplicate")
	case in.Move && in.TargetBankID == "":
		return copyBankOut{}, refusal("move goes with target_bank_id")
	case in.Duplicate && len(in.QuestionIDs) > 0:
		return copyBankOut{}, refusal("duplicate copies the whole bank, without question_ids")
	case !in.Duplicate && len(in.QuestionIDs) == 0:
		return copyBankOut{}, refusal("question_ids names the questions to copy")
	case in.Name != "" && !in.Duplicate:
		return copyBankOut{}, refusal("name goes with duplicate")
	case (in.WorkspaceID == "") != (in.QuizName == ""):
		return copyBankOut{}, refusal("workspace_id and quiz_name go together, for a new quiz")
	case in.TopicID != "" && in.QuizName == "":
		return copyBankOut{}, refusal("topic_id files a new quiz; it goes with quiz_name")
	case (in.QuizID != "" || in.QuizName != "") && len(in.QuestionIDs) > quizCopyMax:
		return copyBankOut{}, refusal(fmt.Sprintf("at most %d questions go into a quiz at a time", quizCopyMax))
	}
	switch {
	case in.TargetBankID != "":
		return t.copyToBank(ctx, c, in)
	case in.QuizID != "":
		return t.copyIntoQuiz(ctx, c, in)
	case in.Duplicate:
		var made struct {
			store.ItemBank
			QuestionIDs   []string             `json:"questionIds"`
			DroppedAssets []store.DroppedAsset `json:"droppedAssets"`
		}
		body := map[string]any{}
		if in.Name != "" {
			body["name"] = in.Name
		}
		if err := t.send(ctx, c, http.MethodPost, pathOf("item-banks", in.BankID, "duplicate"), nil, body, &made); err != nil {
			return copyBankOut{}, failed(err, "whether the bank was duplicated is not known; browse_bank lists the user's banks")
		}
		c.wrote("duplicate_bank", "", bankItem(made.ID))
		row := t.bankRowOf(made.ItemBank)
		return copyBankOut{Copied: made.Count, Bank: &row, QuestionIDs: made.QuestionIDs, ImagesDropped: droppedImages(made.DroppedAssets)}, nil
	}
	body := map[string]any{"workspaceId": in.WorkspaceID, "questionIds": in.QuestionIDs, "title": in.QuizName}
	if in.TopicID != "" {
		body["topicId"] = in.TopicID
	}
	var made struct {
		apimodel.Material
		QuestionIDs   []string             `json:"questionIds"`
		DroppedAssets []store.DroppedAsset `json:"droppedAssets"`
	}
	if err := t.send(ctx, c, http.MethodPost, pathOf("item-banks", in.BankID, "quizzes"), nil, body, &made); err != nil {
		return copyBankOut{}, failed(err, "whether the quiz was made is not known")
	}
	c.wrote("copy_bank_questions", made.WorkspaceID, store.MCPItem{Kind: store.MCPItemMaterial, ID: made.ID})
	return copyBankOut{
		Copied: len(made.QuestionIDs), QuizID: made.ID, WorkspaceID: made.WorkspaceID, TopicID: in.TopicID, Created: true,
		QuestionIDs: made.QuestionIDs, ImagesDropped: droppedImages(made.DroppedAssets),
	}, nil
}

// copyToBank copies (or moves) picks into another bank. One route admits both
// banks and its 404 cannot say which fell short, so both are read first and a
// role short of the copy is refused naming the bank.
func (t *tools) copyToBank(ctx context.Context, c *call, in copyBankIn) (copyBankOut, error) {
	source, err := t.readBank(ctx, c, in.BankID)
	if err != nil {
		return copyBankOut{}, failed(err, "nothing was copied")
	}
	target, err := t.readBank(ctx, c, in.TargetBankID)
	if err != nil {
		return copyBankOut{}, failed(err, "nothing was copied")
	}
	if !canEditBank(target.Role) {
		return copyBankOut{}, refusal("The user can read bank " + in.TargetBankID + " but not add to it.")
	}
	if in.Move && !canEditBank(source.Role) {
		return copyBankOut{}, refusal("The user can read bank " + in.BankID + " but not move questions out of it.")
	}
	var copied struct {
		QuestionIDs   []string             `json:"questionIds"`
		DroppedAssets []store.DroppedAsset `json:"droppedAssets"`
	}
	body := map[string]any{"targetBankId": in.TargetBankID, "questionIds": in.QuestionIDs, "move": in.Move}
	if err := t.send(ctx, c, http.MethodPost, pathOf("item-banks", in.BankID, "questions", "copy"), nil, body, &copied); err != nil {
		return copyBankOut{}, failed(err, "whether the questions were copied is not known; browse_bank shows both banks as they are now")
	}
	c.wrote("copy_to_bank", "", bankItem(in.TargetBankID))
	return copyBankOut{Copied: len(copied.QuestionIDs), TargetBankID: in.TargetBankID, Moved: in.Move,
		QuestionIDs: copied.QuestionIDs, ImagesDropped: droppedImages(copied.DroppedAssets)}, nil
}

// copyIntoQuiz adds copies of the picks to the end of a quiz through its live
// rooms (the route's insert).
func (t *tools) copyIntoQuiz(ctx context.Context, c *call, in copyBankIn) (copyBankOut, error) {
	var copied struct {
		Questions     []map[string]any     `json:"questions"`
		DroppedAssets []store.DroppedAsset `json:"droppedAssets"`
	}
	body := map[string]any{"bankId": in.BankID, "questionIds": in.QuestionIDs, "insert": true}
	if err := t.send(ctx, c, http.MethodPost, pathOf("quizzes", in.QuizID, "bank-questions"), nil, body, &copied); err != nil {
		return copyBankOut{}, failed(err, "whether the questions were added to the quiz is not known; fetch shows the quiz as it is now")
	}
	place := t.wroteItem(ctx, c, "copy_bank_questions", store.MCPItem{Kind: store.MCPItemMaterial, ID: in.QuizID})
	ids := make([]string, len(copied.Questions))
	for i, q := range copied.Questions {
		ids[i], _ = q["id"].(string)
	}
	return copyBankOut{Copied: len(ids), QuizID: in.QuizID, WorkspaceID: place.WorkspaceID, QuestionIDs: ids,
		ImagesDropped: droppedImages(copied.DroppedAssets)}, nil
}
