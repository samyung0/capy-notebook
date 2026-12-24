package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"net/http"
	"slices"
	"strings"
	"sync"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Chat document tools: discovery, inspection and direct edits of Plate
// materials and editable sources. Go validates the trusted context, the
// resource, the actor's operation and the command shapes, then the
// collaboration authority applies the edit against the durable pre-state and
// returns the receipt. PDFs are refused before any content is read.

type internalDocumentsListReq struct {
	WorkspaceID string `json:"workspaceId"`
	UserID      string `json:"userId"`
	// Scope "account" lists the actor's account scope instead of a workspace:
	// WorkspaceID's items, or else the items with no workspace.
	Scope string `json:"scope"`
}

type documentListItem struct {
	Kind         agenttools.ResourceKind `json:"kind"`
	ID           string                  `json:"id"`
	Title        string                  `json:"title"`
	Format       string                  `json:"format"`
	MaterialKind string                  `json:"materialKind"`
	TopicID      *string                 `json:"topicId,omitempty"`
	Editable     bool                    `json:"editable"`
	Reason       string                  `json:"reason,omitempty"`
}

const pdfRefusal = "Cannot edit PDF files."

func (a *api) internalDocumentsActor(w http.ResponseWriter, r *http.Request, userID, workspaceID string, edit bool) bool {
	if !a.pipelineSecretOK(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "unauthorized"})
		return false
	}
	if workspaceID == "" || userID == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_input", "message": "workspaceId and userId are required"})
		return false
	}
	status, err := a.s.AccountAccess(r.Context(), userID)
	if err != nil {
		a.fail(w, err)
		return false
	}
	if !status.CanAuthenticate() {
		a.fail(w, status.Err())
		return false
	}
	if edit {
		err = a.s.AssertWorkspaceEditor(r.Context(), userID, workspaceID)
		if errors.Is(err, store.ErrForbidden) || errors.Is(err, store.ErrNotFound) {
			permissionRefusal(w)
			return false
		}
	} else {
		_, err = a.s.WorkspaceEffectiveRole(r.Context(), userID, workspaceID)
	}
	if err != nil {
		a.fail(w, store.ErrNotFound)
		return false
	}
	return true
}

// permissionRefusal answers a chat write whose actor may no longer edit the
// turn's workspace (a role change, a removed membership). Chat turns run no
// periodic access check: the pipeline tells the model to stop editing
// (Epo 2026-10-21).
func permissionRefusal(w http.ResponseWriter) {
	writeJSON(w, http.StatusForbidden, map[string]string{
		"code": "permission_denied", "message": "You no longer have permission to edit this workspace, so nothing was changed.",
	})
}

func (a *api) internalListDocuments(w http.ResponseWriter, r *http.Request) {
	var req internalDocumentsListReq
	if err := decode(r, &req); err != nil {
		a.fail(w, err)
		return
	}
	account, ok := a.internalScope(w, r, req.Scope)
	if !ok {
		return
	}
	if account {
		if a.internalAccountActor(w, r, req.UserID) {
			a.listAccountDocuments(w, r, req)
		}
		return
	}
	if !a.internalDocumentsActor(w, r, req.UserID, req.WorkspaceID, false) {
		return
	}
	ctx := r.Context()
	items := []documentListItem{}
	// The agent lists what its user may see: hidden items only for the
	// workspace's owners and editors.
	files, err := a.s.ListFiles(ctx, req.UserID, req.WorkspaceID)
	if err != nil {
		a.fail(w, err)
		return
	}
	for _, f := range files {
		items = append(items, fileListItem(documentListItem{Kind: agenttools.KindSourceFile, ID: f.ID}, f.Name, string(f.Kind)))
	}
	refs, err := a.s.ListMaterialRefs(ctx, req.UserID, req.WorkspaceID)
	if err != nil {
		a.fail(w, err)
		return
	}
	for _, m := range refs {
		items = append(items, documentListItem{
			Kind: agenttools.KindMaterial, ID: m.ID, Title: m.Title, Format: "plate",
			MaterialKind: string(m.Kind), TopicID: m.TopicID, Editable: true,
		})
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}

// fileListItem fills a file's listing row: its edit format, or why it cannot
// be edited.
func fileListItem(item documentListItem, name, kind string) documentListItem {
	item.Title, item.Format = name, kind
	if format := store.SourceEditFormat(name, kind); format != "" && !sourceupload.FilesEditable {
		item.Format, item.Reason = format, viewOnlyReason
	} else if format != "" {
		item.Format, item.Editable = format, true
	} else if kind == "pdf" {
		item.Reason = pdfRefusal
	} else {
		item.Reason = "This file type cannot be edited."
	}
	return item
}

// learnerInspectedQuestions replaces each inspected quiz question, whose text
// is the question JSON, with its answer-free learner view in the order seed
// fixes (the user and quiz, as the quiz page), so a question read a page at a
// time reads the same on every page.
func learnerInspectedQuestions(children []json.RawMessage, seed string) ([]json.RawMessage, error) {
	out := make([]json.RawMessage, len(children))
	for i, raw := range children {
		var child struct {
			ID   string `json:"id"`
			Type string `json:"type"`
			Text string `json:"text"`
		}
		if err := json.Unmarshal(raw, &child); err != nil {
			return nil, err
		}
		out[i] = raw
		if child.Type != "quiz_question" {
			continue
		}
		var q map[string]any
		if err := json.Unmarshal([]byte(child.Text), &q); err != nil {
			return nil, err
		}
		views, err := questions.LearnerViewsSeeded([]map[string]any{q}, seed)
		if err != nil {
			return nil, unreadableQuestion(err)
		}
		text, err := json.Marshal(views[0])
		if err != nil {
			return nil, err
		}
		child.Text = string(text)
		if out[i], err = json.Marshal(child); err != nil {
			return nil, err
		}
	}
	return out, nil
}

type internalDocumentsInspectReq struct {
	WorkspaceID string                 `json:"workspaceId"`
	UserID      string                 `json:"userId"`
	Scope       string                 `json:"scope"`
	Target      agenttools.ResourceRef `json:"target"`
	Start       int                    `json:"start"`
	Count       int                    `json:"count"`
	// Office is inspect_office_document's read of an Office file; without it
	// an Office file is refused (inspect_document's call).
	Office *officeInspectQuery `json:"office"`
	// Assets: MCP's fetch of a note, whose image blocks also name the asset
	// each shows and its caption (noteImageProperties), which MCP's markdown
	// places by `asset:<id>` (Epo 2026-12-02). The chat never sends it.
	Assets bool `json:"assets"`
}

// officeInspectQuery is inspect_office_document's arguments: an XLSX sheet
// and range, a DOCX or PPTX page, a PPTX slide, or in any format the ids of
// pictures and charts an earlier read listed (Epo 2026-10-24, Q278, Q284).
type officeInspectQuery struct {
	Sheet string   `json:"sheet"`
	Range string   `json:"range"`
	Start int      `json:"start"`
	Count int      `json:"count"`
	Slide int      `json:"slide"`
	IDs   []string `json:"ids"`
}

// The pictures and charts one by-id read names (the engine's limits.json
// inspectIds.perCall, which a test keeps equal), and the bytes of one id: a
// story or drawing part path and a short suffix, with room for long part
// names (Epo 2026-10-26, Q381).
const (
	officeIDsPerCall = agenttools.OfficeIDsPerCall
	officeIDBytes    = 256
)

// officeIDs is a by-id read's ids as the engine repairs them (trimmed of
// spaces, quotes and brackets, blanks and repeats dropped, Q277), in the
// order asked, which Go forwards in place of the raw list; and why they are
// refused, "" when they pass: an id past its bytes, more ids than a call
// reads, or none left (review r2 N2, r3 N3).
func officeIDs(raw []string) ([]string, string) {
	var ids []string
	seen := map[string]bool{}
	for _, id := range raw {
		if len(id) > officeIDBytes {
			return nil, fmt.Sprintf("An id is at most %d bytes; copy each id whole from an earlier inspect_office_document read.", officeIDBytes)
		}
		id = strings.TrimSpace(strings.Trim(strings.TrimSpace(id), "[]\"'`"))
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		if ids = append(ids, id); len(ids) > officeIDsPerCall {
			return nil, fmt.Sprintf("ids names at most %d pictures and charts a call; read the rest in another call.", officeIDsPerCall)
		}
	}
	if len(raw) > 0 && len(ids) == 0 {
		return nil, "ids names the pictures and charts to read, each id copied from an earlier read."
	}
	return ids, ""
}

// officeToolsMessage answers an Office file sent to the general document
// tools (Epo 2026-10-20). While files are view-only no Office tool is
// offered (Epo 2026-12-11), so it names the index read every file has.
func officeToolsMessage() string {
	if sourceupload.FilesEditable {
		return `Office files are read and edited with inspect_office_document and edit_office_document, offered after read_skill("office_building").`
	}
	return `Office files are read with read_document.`
}

// filesViewOnlyMessage answers a chat edit or create of a file while files
// are view-only (Q858 A).
const filesViewOnlyMessage = "Files are view-only: they cannot be edited, so nothing was changed. Edit only study materials."

// documentInWorkspace answers false, with the refusal written, for a
// document outside the request's workspace. A file there that this
// workspace's chat edited answers `moved_out` (Q468), so the model learns it
// was moved out; anything else is a plain not found, which never confirms a
// document exists elsewhere.
func (a *api) documentInWorkspace(w http.ResponseWriter, r *http.Request, userID string, target agenttools.ResourceRef, workspaceID string) bool {
	wsID, err := a.s.ResourceWorkspaceID(r.Context(), target.Kind, target.ID, true)
	if err == nil && wsID == workspaceID {
		// An item hidden from members is not found for a viewer's turn.
		if target.Kind == agenttools.KindMaterial {
			_, err = a.s.MaterialEffectiveRole(r.Context(), userID, target.ID)
		} else {
			_, err = a.s.FileEffectiveRole(r.Context(), userID, target.ID)
		}
		if err != nil {
			a.fail(w, err)
			return false
		}
		return true
	}
	if err == nil && target.Kind == agenttools.KindSourceFile {
		if edited, err := a.s.FileEditedInWorkspace(r.Context(), target.ID, workspaceID); err == nil && edited {
			writeJSON(w, http.StatusNotFound, map[string]string{"code": "moved_out", "message": "this file was moved out of this workspace"})
			return false
		}
	}
	a.fail(w, store.ErrNotFound)
	return false
}

// pageCount is an inspection page's size: 60 targets unless 1 to 200 are asked.
func pageCount(count int) int {
	if count <= 0 || count > 200 {
		return 60
	}
	return count
}

func (a *api) internalInspectDocument(w http.ResponseWriter, r *http.Request) {
	var req internalDocumentsInspectReq
	if err := decode(r, &req); err != nil {
		a.fail(w, err)
		return
	}
	account, ok := a.internalScope(w, r, req.Scope)
	if !ok {
		return
	}
	ctx := r.Context()
	if account {
		if req.WorkspaceID != "" {
			refuseAccountWorkspace(w)
			return
		}
		if !a.internalAccountActor(w, r, req.UserID) {
			return
		}
		if _, ok := a.accountTarget(w, r, req.UserID, req.Target, false); !ok {
			return
		}
	} else {
		if !a.internalDocumentsActor(w, r, req.UserID, req.WorkspaceID, false) {
			return
		}
		if !a.documentInWorkspace(w, r, req.UserID, req.Target, req.WorkspaceID) {
			return
		}
	}
	req.Start, req.Count = max(req.Start, 0), pageCount(req.Count)
	switch req.Target.Kind {
	case agenttools.KindMaterial:
		mt, err := a.s.GetMaterial(ctx, req.Target.ID)
		if err != nil {
			a.fail(w, err)
			return
		}
		inspection, err := a.s.InspectMaterialDocument(ctx, req.UserID, req.Target.ID)
		if err != nil {
			a.failDocument(w, err)
			return
		}
		total := len(inspection.Blocks)
		end := min(req.Start+req.Count, total)
		blocks := inspection.Blocks[min(req.Start, total):end]
		if req.Assets && mt.Kind == store.MaterialNote {
			if err := a.noteImageProperties(ctx, req.Target.ID, blocks); err != nil {
				a.fail(w, err)
				return
			}
		}
		if req.Assets && mt.Kind == store.MaterialFlashcards {
			if err := a.cardVisuals(ctx, req.Target.ID, blocks); err != nil {
				a.fail(w, err)
				return
			}
		}
		// The agent reads a quiz's keys only for a user who may edit it.
		if mt.Kind == "quiz" {
			err := a.s.AssertMaterialEditor(ctx, req.UserID, req.Target.ID)
			if err != nil && !errors.Is(err, store.ErrForbidden) {
				a.fail(w, err)
				return
			}
			if err != nil {
				for i := range blocks {
					blocks[i].Children, err = learnerInspectedQuestions(blocks[i].Children, req.UserID+"/"+req.Target.ID)
					if errors.Is(err, materialdoc.ErrInvalid) {
						// A question the room holds that Go cannot show a
						// reader: unreadable, as material reads answer it
						// (Epo 2026-12-21, "MCP quiz read 422").
						obs.Log(ctx).Warn("material content unreadable", "material_id", req.Target.ID, "error", err)
						obs.ResponseError(w, err)
						writeJSON(w, http.StatusUnprocessableEntity, map[string]string{
							"code": "material_content_unreadable", "message": "material content could not be decoded",
						})
						return
					}
					if err != nil {
						a.fail(w, err)
						return
					}
				}
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"format": "plate", "materialKind": mt.Kind, "title": mt.Title,
			"incarnation":         inspection.RoomSchema,
			"supportedOperations": materialOperations(string(mt.Kind)),
			"blocks":              blocks, "total": total, "nextStart": nextStart(end, total),
		})
	case agenttools.KindSourceFile:
		file, err := a.s.GetFile(ctx, req.Target.ID)
		if err != nil {
			a.fail(w, err)
			return
		}
		format := store.SourceEditFormat(file.Name, string(file.Kind))
		if format == "" {
			message := "This file type cannot be edited."
			if file.Kind == "pdf" {
				message = pdfRefusal
			}
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"code": "unsupported_format", "message": message})
			return
		}
		// Office files have their own tools (Epo 2026-10-20); while files are
		// view-only there is none, so no Office read reaches the engine (Epo
		// 2026-12-11).
		office := format != "text"
		if office != (req.Office != nil) || (office && !sourceupload.FilesEditable) {
			message := officeToolsMessage()
			if !office {
				message = "inspect_office_document reads Word, Excel and PowerPoint files; read this file with inspect_document."
			}
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"code": "unsupported_operation", "message": message})
			return
		}
		// A text file's inspect carries no office object.
		var ids []string
		if req.Office != nil {
			var message string
			if ids, message = officeIDs(req.Office.IDs); message != "" {
				writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"code": "invalid_input", "message": message})
				return
			}
		}
		var query *store.OfficeQuery
		switch {
		case len(ids) > 0:
			// Pictures and charts by id; the engine bounds the call and its answer.
			query = &store.OfficeQuery{IDs: ids}
		case format == "xlsx":
			query = &store.OfficeQuery{Sheet: req.Office.Sheet, Range: req.Office.Range}
		case format == "docx":
			// A page of its paragraphs, the first with the file's paragraph
			// styles (Epo 2026-10-21).
			query = &store.OfficeQuery{Start: max(req.Office.Start, 0), Count: pageCount(req.Office.Count)}
		case format == "pptx":
			// A page of its slides, the first with the deck's layouts, or one
			// slide's shapes and a page of its paragraphs (Epo 2026-10-20).
			query = &store.OfficeQuery{
				Slide: max(req.Office.Slide, 0), Start: max(req.Office.Start, 0), Count: pageCount(req.Office.Count),
			}
		}
		inspection, err := a.s.InspectSourceDocument(ctx, req.UserID, req.Target.ID, query)
		if err != nil {
			a.failDocument(w, err)
			return
		}
		body := map[string]any{
			"format": inspection.Format, "title": file.Name,
			"incarnation": inspection.Epoch, "access": inspection.Access,
		}
		switch {
		case query != nil && len(inspection.Scoped) == 0:
			// A collaboration server without the engine's scoped reads.
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{
				"code": "unsupported_operation", "message": "Reading this file is not available yet.",
			})
			return
		case query != nil:
			// The pipeline's DOCX page names its commands in the tool's
			// description, so no supportedOperations (review r2 L7).
			body["scoped"] = inspection.Scoped
		default:
			lines := textLines(deref(inspection.Text))
			total := len(lines)
			end := min(req.Start+req.Count, total)
			body["lines"] = lines[min(req.Start, total):end]
			body["total"], body["nextStart"] = total, nextStart(end, total)
			body["supportedOperations"] = textOperations
		}
		writeJSON(w, http.StatusOK, body)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_input", "message": "unsupported target kind"})
	}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func nextStart(end, total int) any {
	if end >= total {
		return nil
	}
	return end
}

type textLine struct {
	Start int    `json:"start"`
	Text  string `json:"text"`
}

// textLines splits a text source into lines with UTF-16 offsets, the unit
// the collaboration Y.Text indexes by.
func textLines(text string) []textLine {
	lines := []textLine{}
	offset := 0
	for _, line := range strings.SplitAfter(text, "\n") {
		if line == "" {
			continue
		}
		lines = append(lines, textLine{Start: offset, Text: strings.TrimRight(line, "\n")})
		offset += utf16Len(line)
	}
	return lines
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r >= 0x10000 {
			n += 2
		} else {
			n++
		}
	}
	return n
}

// textOperations are the edit commands a text source supports.
var textOperations = []string{"replace_text"}

// materialOperations are the edit commands a material kind supports: the
// "supported:" line of its inspection and of a refusal for its kind.
func materialOperations(kind string) []string {
	switch kind {
	case "quiz":
		// add_questions adds and replaces questions; the model's edit removes.
		return []string{"remove_question", "(add or replace questions with add_questions)"}
	case "flashcards":
		return []string{"replace_card", "add_card", "remove_card"}
	case "mindmap", "diagram":
		// The one mermaid block, rewritten as a ```mermaid fence (Epo 2026-10-21).
		return []string{"replace_block"}
	default:
		return []string{"replace_text", "replace_block", "insert_markdown", "remove_block"}
	}
}

// failDocument maps authority refusals to the typed tool error shape.
func (a *api) failDocument(w http.ResponseWriter, err error) {
	obs.ResponseError(w, err)
	var refusal *store.EditRefusal
	if errors.As(err, &refusal) {
		body := map[string]any{"code": refusal.Code, "message": refusal.Message}
		if len(refusal.Details) > 0 {
			body["details"] = refusal.Details
		}
		writeJSON(w, http.StatusConflict, body)
		return
	}
	if errors.Is(err, store.ErrAuthorityUnavailable) {
		writeJSON(w, http.StatusServiceUnavailable, map[string]string{"code": "outcome_unknown", "message": "The document authority is unavailable."})
		return
	}
	a.fail(w, err)
}

type internalDocumentsEditReq struct {
	WorkspaceID        string `json:"workspaceId"`
	UserID             string `json:"userId"`
	Scope              string `json:"scope"`
	AssistantMessageID string `json:"assistantMessageId"`
	ToolCallID         string `json:"toolCallId"`
	// MCP names an MCP call in place of the chat turn's two ids
	// (internal_actor.go).
	MCP      *mcpCaller             `json:"mcp"`
	Target   agenttools.ResourceRef `json:"target"`
	Commands []json.RawMessage      `json:"commands"`
	// Provenance is what this edit was written from, resolved by the retrieval
	// service from the excerpt ids the model named. It is appended to the
	// material's stored record; absent for a workspace edit.
	Provenance *store.Provenance `json:"provenance"`
	// The library figures the commands' markdown or questions place, rendered
	// by the retrieval service; each becomes an editor asset of the note or quiz.
	Figures []agentFigure `json:"figures"`
	// Office says the commands are edit_office_document's: only an Office
	// file takes them, and an Office file takes no others.
	Office bool `json:"office"`
}

func (a *api) internalEditDocument(w http.ResponseWriter, r *http.Request) {
	var req internalDocumentsEditReq
	if err := decode(r, &req); err != nil {
		a.fail(w, err)
		return
	}
	if code, err := validateProvenance(req.Provenance); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": code, "message": err.Error()})
		return
	}
	a.editAgentDocument(w, r, req)
}

// operationLocks run the attempts of one agent operation id one at a time
// (Epo 2026-10-20, review finding 3): when the retrieval service gives up on
// an attempt and posts the same operation again, the retry waits for the
// first attempt, which keeps running uncancelled, and then replays its
// receipt instead of finding its own edit landed and refusing as stale. The
// gateway runs as one process in UAT and production (deploy/), so the lock is
// in memory; the zero value is ready.
type operationLocks struct {
	mu   sync.Mutex
	held map[string]chan struct{}
}

// lock waits until no other attempt of id runs, or ctx ends, and returns the
// release.
func (l *operationLocks) lock(ctx context.Context, id string) (func(), error) {
	for {
		l.mu.Lock()
		running, busy := l.held[id]
		if !busy {
			if l.held == nil {
				l.held = map[string]chan struct{}{}
			}
			done := make(chan struct{})
			l.held[id] = done
			l.mu.Unlock()
			return func() {
				l.mu.Lock()
				delete(l.held, id)
				l.mu.Unlock()
				close(done)
			}, nil
		}
		l.mu.Unlock()
		select {
		case <-running:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

// editAgentDocument applies one chat edit: the internal edit route with a
// model's commands, or the bank copy route appending the bank's questions with
// their credits. Callers have checked the provenance origin.
func (a *api) editAgentDocument(w http.ResponseWriter, r *http.Request, req internalDocumentsEditReq) {
	account, ok := a.internalScope(w, r, req.Scope)
	if !ok {
		return
	}
	if account && req.WorkspaceID != "" {
		refuseAccountWorkspace(w)
		return
	}
	if account && !a.internalAccountActor(w, r, req.UserID) ||
		!account && !a.internalDocumentsActor(w, r, req.UserID, req.WorkspaceID, true) {
		return
	}
	if !writeActorGiven(req.AssistantMessageID, req.ToolCallID, req.MCP) || len(req.Commands) == 0 {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_input", "message": "assistantMessageId, toolCallId and commands are required"})
		return
	}
	ctx := r.Context()
	// An account call's conversation is the actor's account one (""), as its
	// request names no workspace.
	actor, ok := a.bindWriteActor(w, r, req.UserID, req.WorkspaceID, req.AssistantMessageID, req.ToolCallID, req.MCP)
	if !ok {
		return
	}
	opID := actor.operationID()
	unlock, err := a.operations.lock(ctx, opID)
	if err != nil {
		a.fail(w, err)
		return
	}
	defer unlock()
	hash, err := store.RequestHash(hashFigures(map[string]any{
		"target": req.Target, "commands": req.Commands, "provenance": req.Provenance,
	}, req.Figures))
	if err != nil {
		a.fail(w, err)
		return
	}
	if existing, err := a.s.ReplayAgentOperation(ctx, opID, hash); err == nil {
		writeJSON(w, http.StatusOK, existing)
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		a.fail(w, err)
		return
	}
	if account {
		if _, ok := a.accountTarget(w, r, req.UserID, req.Target, true); !ok {
			return
		}
	} else if !a.documentInWorkspace(w, r, req.UserID, req.Target, req.WorkspaceID) {
		return
	}
	var normalized []json.RawMessage
	// Provenance accumulates over the edits of a curated material: the stored
	// record is merged with this edit's books before the authority writes it in
	// the same transaction as the content.
	var provenance *store.Provenance
	// The rows insert_markdown created for the note's knowledge checks. They are
	// discarded unless the edit commits or its outcome is unknown, so a refused
	// edit leaves no hidden rows behind.
	var embedded []string
	// The figure assets the edit added, discarded on the same terms.
	var assets []string
	// The top-level blocks the edit's markdown became, for the receipt.
	var blockIDs []string
	discard := true
	defer func() {
		if discard && len(embedded) > 0 {
			if err := a.s.DiscardEmbeddedDrafts(context.WithoutCancel(ctx), req.Target.ID, embedded); err != nil {
				obs.Log(ctx).Warn("refused edit left its embedded rows", "note_id", req.Target.ID, "error", err)
			}
		}
		if discard && len(assets) > 0 {
			if err := a.s.DiscardAgentAssets(context.WithoutCancel(ctx), req.Target.ID, assets); err != nil {
				obs.Log(ctx).Warn("refused edit left its figure assets", "note_id", req.Target.ID, "error", err)
			}
		}
	}()
	if len(req.Figures) > 0 && req.Target.Kind != agenttools.KindMaterial {
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_input", "message": "only a note or a quiz shows figures"})
		return
	}
	if req.Office && req.Target.Kind != agenttools.KindSourceFile {
		writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"code": "unsupported_operation", "message": officeOnlyMessage})
		return
	}
	switch req.Target.Kind {
	case agenttools.KindMaterial:
		mt, err := a.s.GetMaterial(ctx, req.Target.ID)
		if err != nil {
			a.fail(w, err)
			return
		}
		if len(req.Figures) > 0 && mt.Kind != "note" && mt.Kind != "quiz" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_input", "message": "only a note or a quiz shows figures"})
			return
		}
		var drafts []store.EmbeddedDraft
		figures := newAgentFigures(actor.messageID, actor.callID, req.Figures)
		commands := req.Commands
		if mt.Kind == "quiz" {
			if commands, err = figures.resolveQuizCommands(commands); err != nil {
				a.failDocument(w, err)
				return
			}
		}
		written, markdownCommands := 0, 0
		convert := a.editMarkdown(ctx, commands)
		normalized, err = normalizeMaterialCommands(string(mt.Kind), commands, func(i int, _ string) ([]any, error) {
			converted, err := convert(i)
			if err != nil {
				return nil, err
			}
			blocks, fences, err := a.noteBlocksFromMarkdown(ctx, actor, req.Target.ID, i, converted, figures)
			drafts = append(drafts, fences...)
			written += len(blocks)
			markdownCommands++
			for _, block := range blocks {
				if id, ok := block.(map[string]any)["id"].(string); ok {
					blockIDs = append(blockIDs, id)
				}
			}
			return blocks, err
		})
		if err != nil {
			a.failDocument(w, err)
			return
		}
		films, err := a.checkAgentFilms(ctx, req.UserID, mt.ID, nil, drafts, normalized...)
		if err != nil {
			a.failDocument(w, err)
			return
		}
		// A write cannot say which of its sources went into which quiz or
		// flashcards fence, so every fence's item records all of them (Epo
		// 2026-10-10: over-credit), and the note keeps them only when the write
		// put anything else in it.
		var fence *store.Provenance
		if req.Provenance != nil && len(drafts) > 0 {
			fence = req.Provenance
			for i := range drafts {
				drafts[i].Provenance = fence
			}
			if markdownCommands == len(req.Commands) && written == len(drafts) {
				req.Provenance = nil
			}
		}
		if req.Provenance != nil {
			var code string
			provenance, code, err = mergeProvenance(mt.Provenance, req.Provenance)
			if err != nil {
				writeJSON(w, http.StatusBadRequest, map[string]string{"code": code, "message": err.Error()})
				return
			}
		}
		if code, err := a.checkFooterLicence(ctx, mt, provenance, fence); err != nil {
			if code == "" {
				a.fail(w, err)
			} else {
				writeJSON(w, http.StatusBadRequest, map[string]string{"code": code, "message": err.Error()})
			}
			return
		}
		for _, draft := range drafts {
			if err := a.s.EnsureEmbeddedMaterial(ctx, req.UserID, req.Target.ID, draft); err != nil {
				if errors.Is(err, materialdoc.ErrInvalid) {
					err = refusal(agenttools.ErrInvalidInput, "%s", err.Error())
				}
				a.failDocument(w, err)
				return
			}
			embedded = append(embedded, draft.ID)
		}
		// Linked before the edit, whose room save does not say who wrote it.
		if len(films) > 0 {
			if err := a.s.LinkFilms(ctx, req.UserID, req.Target.ID, films); err != nil {
				a.failDocument(w, err)
				return
			}
		}
		// Like the rows, the figures' assets exist before the blocks that
		// reference them are inserted.
		if len(figures.used) > 0 {
			if assets, err = a.ensureFigureAssets(ctx, req, figures); err != nil {
				a.failDocument(w, err)
				return
			}
		}
	case agenttools.KindSourceFile:
		if req.Provenance != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{
				"code": "invalid_input", "message": "only study materials carry provenance",
			})
			return
		}
		file, err := a.s.GetFile(ctx, req.Target.ID)
		if err != nil {
			a.fail(w, err)
			return
		}
		format := store.SourceEditFormat(file.Name, string(file.Kind))
		// While files are view-only no file is edited (Q854 A).
		if format == "" || !sourceupload.FilesEditable {
			message := "This file type cannot be edited."
			if file.Kind == "pdf" {
				message = pdfRefusal
			} else if !sourceupload.FilesEditable {
				message = filesViewOnlyMessage
			}
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"code": "unsupported_format", "message": message})
			return
		}
		// Office files have their own tool (Epo 2026-10-20).
		if office := format != "text"; office != req.Office {
			message := officeToolsMessage()
			if !office {
				message = officeOnlyMessage
			}
			writeJSON(w, http.StatusUnprocessableEntity, map[string]string{"code": "unsupported_operation", "message": message})
			return
		}
		if req.Office {
			normalized, err = NormalizeOfficeCommands(format, req.Commands)
		} else {
			normalized, err = normalizeTextCommands(req.Commands)
		}
		if err != nil {
			a.failDocument(w, err)
			return
		}
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{"code": "invalid_input", "message": "unsupported target kind"})
		return
	}
	// Uncancelled: an attempt the retrieval service gave up on still finishes
	// under the operation's lock, so its retry replays the receipt.
	receipt, err := a.s.EditDocument(context.WithoutCancel(ctx), req.UserID, store.DocumentTarget{Kind: req.Target.Kind, ID: req.Target.ID}, normalized, provenance, store.DocumentOperation{
		ID: opID, RequestHash: hash, ToolVersion: 1, ConversationID: actor.conversationID, MessageID: actor.messageID, CallID: actor.callID,
	})
	// Only the authority's refusal is final; a lost answer may have committed.
	var editRefusal *store.EditRefusal
	discard = errors.As(err, &editRefusal)
	if err != nil {
		a.failDocument(w, err)
		return
	}
	if receipt.Effect != nil {
		receipt.Effect.BlockIDs = blockIDs
	}
	writeJSON(w, http.StatusOK, receipt)
}

// checkFooterLicence refuses an agent or bank write that would put two
// copyleft families in a note's footer, which credits the note's own sources
// with its live embeds': a write to the note (merged, its record after the
// write, and fence, the record of the items the write embeds) or to one of
// its embeds (merged, that embed's record after the write). The code is empty
// for a failure other than the refusal.
func (a *api) checkFooterLicence(ctx context.Context, mt store.Material, merged, fence *store.Provenance) (string, error) {
	switch {
	case mt.Kind == "note" && (merged != nil || fence != nil):
		if merged != nil {
			mt.Provenance = merged
		}
		if fence == nil {
			return a.s.CheckFooterLicence(ctx, mt)
		}
		return a.s.CheckFooterLicence(ctx, mt, fence)
	case mt.ParentMaterialID != "" && merged != nil:
		note, err := a.s.GetMaterial(ctx, mt.ParentMaterialID)
		if err != nil {
			return "", err
		}
		return a.s.CheckFooterLicence(ctx, note, merged)
	}
	return "", nil
}

// nestingBlocks are the note blocks that hold blocks, an image among them.
var nestingBlocks = []string{"column_group", "callout", "table"}

// noteImageProperties adds to the image and audio blocks of a note's
// inspected page the asset each shows (assetId, name), its caption and width, which
// the inspection leaves out, and to a block holding blocks (columns, a
// callout, a table) the images and audio inside it: read from the note as its
// live room projects it, so a block the projection does not hold yet keeps
// none.
func (a *api) noteImageProperties(ctx context.Context, id string, blocks []store.InspectedBlock) error {
	if !slices.ContainsFunc(blocks, func(b store.InspectedBlock) bool {
		return isMediaBlock(b.Type) || slices.Contains(nestingBlocks, b.Type)
	}) {
		return nil
	}
	a.projectLive(ctx, id)
	mt, err := a.s.GetMaterial(ctx, id)
	if err != nil {
		return err
	}
	doc, err := materialdoc.Parse(mt.Content)
	if err != nil {
		return err
	}
	nodes := map[string]map[string]any{}
	for _, node := range doc.Value {
		if id, _ := node["id"].(string); id != "" {
			nodes[id] = node
		}
	}
	for i := range blocks {
		node := nodes[blocks[i].ID]
		if slices.Contains(nestingBlocks, blocks[i].Type) {
			blocks[i].Images = nestedImages(node)
			continue
		}
		image, ok := imageOf(node)
		if !isMediaBlock(blocks[i].Type) || !ok {
			continue
		}
		if blocks[i].Properties == nil {
			blocks[i].Properties = map[string]string{}
		}
		blocks[i].Properties["assetId"], blocks[i].Properties["name"] = image.AssetID, image.Name
		if image.Caption != "" {
			blocks[i].Properties["caption"] = image.Caption
		}
		if image.Width != "" {
			blocks[i].Properties["width"] = image.Width
		}
	}
	return nil
}

// cardVisuals adds to each card of a set's inspected page its visuals, which
// the inspection leaves out, for MCP's fetch (Epo 2026-12-05, card images;
// 2026-12-18, both faces and films): image and backImage name picture assets,
// film and backFilm film files, read from the set as its live room projects
// it.
func (a *api) cardVisuals(ctx context.Context, id string, blocks []store.InspectedBlock) error {
	a.projectLive(ctx, id)
	mt, err := a.s.GetMaterial(ctx, id)
	if err != nil {
		return err
	}
	cards, err := materialdoc.ExtractFlashcards(mt.Content)
	if err != nil {
		return err
	}
	visuals := map[string]map[string]string{}
	for _, card := range cards {
		if !card.HasVisual() {
			continue
		}
		v := map[string]string{}
		if card.Image != nil {
			v["image"] = card.Image.AssetID
		}
		if card.BackImage != nil {
			v["backImage"] = card.BackImage.AssetID
		}
		if card.Film != nil {
			v["film"] = card.Film.FileID
		}
		if card.BackFilm != nil {
			v["backFilm"] = card.BackFilm.FileID
		}
		visuals[card.ID] = v
	}
	if len(visuals) == 0 {
		return nil
	}
	for i := range blocks {
		for j, raw := range blocks[i].Children {
			var child map[string]any
			if err := json.Unmarshal(raw, &child); err != nil {
				return err
			}
			cardID, _ := child["id"].(string)
			v, ok := visuals[cardID]
			if child["type"] != "flashcard" || !ok {
				continue
			}
			for key, value := range v {
				child[key] = value
			}
			if blocks[i].Children[j], err = json.Marshal(child); err != nil {
				return err
			}
		}
	}
	return nil
}

// isMediaBlock says whether a block type shows an editor asset by id over
// MCP: an image, or an audio clip (Epo 2026-12-05, "Place it in notes").
func isMediaBlock(typ string) bool { return typ == "img" || typ == "audio" }

// imageOf reads an image or audio node with an asset: its id, type, asset,
// file name, caption text and width.
func imageOf(node map[string]any) (store.InspectedImage, bool) {
	var image store.InspectedImage
	image.AssetID, _ = node["assetId"].(string)
	image.Type, _ = node["type"].(string)
	if !isMediaBlock(image.Type) || image.AssetID == "" {
		return image, false
	}
	image.ID, _ = node["id"].(string)
	image.Name, _ = node["name"].(string)
	image.Width, _ = node["width"].(string)
	caption, _ := node["caption"].([]any)
	for _, leaf := range caption {
		if s, ok := leaf.(map[string]any)["text"].(string); ok {
			image.Caption += s
		}
	}
	return image, true
}

// nestedImages are the images with an asset anywhere inside node, in order.
func nestedImages(node map[string]any) []store.InspectedImage {
	var out []store.InspectedImage
	var walk func(v any)
	walk = func(v any) {
		child, _ := v.(map[string]any)
		if image, ok := imageOf(child); ok {
			out = append(out, image)
			return
		}
		list, _ := child["children"].([]any)
		for _, c := range list {
			walk(c)
		}
	}
	list, _ := node["children"].([]any)
	for _, c := range list {
		walk(c)
	}
	return out
}

// editMarkdown converts an edit's markdown commands (insert_markdown,
// replace_block) all in one collaboration-service child, at the first one
// asked for (Epo 2026-12-11: an edit never takes longer than one conversion),
// so commands refused before it never reach the service. The command at i
// gets its own answer or refusal, as when each converted alone; a refusal of
// the whole fails the edit at its first markdown command.
func (a *api) editMarkdown(ctx context.Context, commands []json.RawMessage) func(i int) (store.ConvertedMarkdown, error) {
	var conversions []store.MarkdownConversion
	source := map[int]int{}
	return func(i int) (store.ConvertedMarkdown, error) {
		if conversions == nil {
			var sources []string
			for command, raw := range commands {
				var c rawCommand
				if json.Unmarshal(raw, &c) == nil && (c.Type == "insert_markdown" || c.Type == "replace_block") && strings.TrimSpace(c.Markdown) != "" {
					source[command] = len(sources)
					sources = append(sources, c.Markdown)
				}
			}
			converted, err := a.s.ConvertAgentMarkdown(ctx, sources)
			if err != nil {
				return store.ConvertedMarkdown{}, err
			}
			conversions = converted
		}
		answer := conversions[source[i]]
		return answer.Converted, answer.Err
	}
}

// noteBlocksFromMarkdown turns an insert_markdown command's conversion into
// blocks. Its quiz and flashcards fences come back as drafts with ids derived
// from the tool call and command, so a retried edit finds their rows instead
// of creating them again; the caller creates the rows before the reference
// blocks are inserted, the order the editor uses. An MCP write's
// `asset:<id>` images are the images of materialID, the note edited.
func (a *api) noteBlocksFromMarkdown(ctx context.Context, actor writeActor, materialID string, command int, converted store.ConvertedMarkdown, figures *agentFigures) ([]any, []store.EmbeddedDraft, error) {
	ids := make([]string, len(converted.Embedded))
	for i := range ids {
		ids[i] = store.ChatMaterialID(actor.messageID, fmt.Sprintf("%s/%d/embedded/%d", actor.callID, command, i))
	}
	content, err := materialdoc.ResolvePendingRefs(string(converted.Document), ids)
	if err != nil {
		return nil, nil, refusal(agenttools.ErrInvalidInput, "%s", strings.TrimPrefix(err.Error(), materialdoc.ErrInvalid.Error()+": "))
	}
	if content, err = figures.resolve(content); err != nil {
		return nil, nil, documentRefusal(err)
	}
	if content, err = a.placeAssetImages(ctx, actor, materialID, content); err != nil {
		return nil, nil, documentRefusal(err)
	}
	// An agent's blocks: figures strictly, as from outside a room.
	doc, err := materialdoc.ParseWrite(content)
	if err != nil {
		return nil, nil, documentRefusal(err)
	}
	blocks := make([]any, len(doc.Value))
	for i, node := range doc.Value {
		blocks[i] = node
	}
	if len(blocks) == 0 {
		return nil, nil, refusal(agenttools.ErrInvalidInput, "insert_markdown needs markdown")
	}
	return blocks, converted.EmbeddedDrafts(ids), nil
}

type rawCommand struct {
	Type            string         `json:"type"`
	TargetID        string         `json:"target_id"`
	ExpectedText    string         `json:"expected_text"`
	Text            string         `json:"text"`
	Markdown        string         `json:"markdown"`
	AfterBlockID    *string        `json:"after_block_id"`
	BlockID         string         `json:"block_id"`
	CardID          string         `json:"card_id"`
	Front           *string        `json:"front"`
	Back            *string        `json:"back"`
	AfterCardID     *string        `json:"after_card_id"`
	QuestionID      string         `json:"question_id"`
	Question        map[string]any `json:"question"`
	AfterQuestionID *string        `json:"after_question_id"`
	ExpectedFront   *string        `json:"expected_front"`
	ExpectedBack    *string        `json:"expected_back"`
	// Image and BackImage are a card's front and back picture asset ids from
	// MCP's save_flashcards: on add_card the new card's, on replace_card the
	// one to set, null removing it and absent keeping it (Epo 2026-12-05,
	// 2026-12-18). The pipeline has checked each is the set's own image.
	Image     json.RawMessage `json:"image"`
	BackImage json.RawMessage `json:"back_image"`
	Film      json.RawMessage `json:"film"`
	BackFilm  json.RawMessage `json:"back_film"`
	// Block and Remove are MCP's update_block (Epo 2026-12-05): the fields
	// to change of a chart, plot, graph or table view, and the entries to
	// remove by list. The collaboration server merges them into the block.
	Block  map[string]any      `json:"block"`
	Remove map[string][]string `json:"remove"`
	raw    json.RawMessage     `json:"-"`
}

// cardVisual reads a picture or film field: set
// says it was sent, asset is "" for null.
func (c rawCommand) cardVisual(name string, raw json.RawMessage) (asset string, set bool, err error) {
	if len(raw) == 0 {
		return "", false, nil
	}
	if string(raw) == "null" {
		return "", true, nil
	}
	if err := json.Unmarshal(raw, &asset); err != nil || strings.TrimSpace(asset) == "" {
		return "", false, refusal(agenttools.ErrInvalidInput, "%s: %s is an id or null", c.Type, name)
	}
	return asset, true, nil
}

func refusal(code agenttools.ErrorCode, format string, args ...any) error {
	return &store.EditRefusal{Code: code, Message: fmt.Sprintf(format, args...)}
}

// kindRefusal refuses a command for its target's kind, naming the commands
// that kind supports (Epo 2026-10-21).
func kindRefusal(command, kind string, supported []string) error {
	return refusal(agenttools.ErrUnsupportedOperation, "%s does not apply to a %s; supported: %s", command, kind, strings.Join(supported, ", "))
}

// documentRefusal names why converted note blocks cannot be stored, as the
// create route does; a refusal already typed passes through.
func documentRefusal(err error) error {
	var typed *store.EditRefusal
	if errors.As(err, &typed) {
		return err
	}
	return refusal(agenttools.ErrInvalidInput, "invalid material document: %s", strings.TrimPrefix(err.Error(), materialdoc.ErrInvalid.Error()+": "))
}

// normalizeMaterialCommands turns model-facing study commands into node-level
// authority commands, building Plate nodes with the same validated builders
// the material routes use. Text and block commands pass through.
//
// insertMarkdown turns the markdown of the i-th command into the blocks to
// insert; it is nil where no note is being edited.
func normalizeMaterialCommands(kind string, raw []json.RawMessage, insertMarkdown func(i int, markdown string) ([]any, error)) ([]json.RawMessage, error) {
	out := make([]json.RawMessage, 0, len(raw))
	for i, item := range raw {
		var c rawCommand
		if err := json.Unmarshal(item, &c); err != nil {
			return nil, refusal(agenttools.ErrInvalidInput, "invalid command: %v", err)
		}
		var normalized any
		switch c.Type {
		case "replace_text":
			if kind != "note" {
				return nil, kindRefusal(c.Type, kind, materialOperations(kind))
			}
			if c.TargetID == "" {
				return nil, refusal(agenttools.ErrInvalidInput, "replace_text on a material needs target_id")
			}
			normalized = map[string]any{"type": "replace_text", "blockId": c.TargetID, "expectedText": c.ExpectedText, "text": c.Text}
		case "insert_markdown", "replace_block":
			// A mindmap's or diagram's mermaid block is replaced like a note's.
			if kind != "note" && !(c.Type == "replace_block" && (kind == "mindmap" || kind == "diagram")) {
				return nil, kindRefusal(c.Type, kind, materialOperations(kind))
			}
			if strings.TrimSpace(c.Markdown) == "" {
				return nil, refusal(agenttools.ErrInvalidInput, "%s needs markdown", c.Type)
			}
			if insertMarkdown == nil {
				return nil, refusal(agenttools.ErrUnsupportedOperation, "%s is not available here", c.Type)
			}
			blocks, err := insertMarkdown(i, c.Markdown)
			if err != nil {
				return nil, err
			}
			// A mindmap or diagram holds its one mermaid block and nothing else,
			// which its editor and viewer draw (review r1 M1).
			if kind != "note" {
				var block map[string]any
				if len(blocks) == 1 {
					block, _ = blocks[0].(map[string]any)
				}
				if block["type"] != "mermaid" {
					return nil, refusal(agenttools.ErrInvalidInput, "replace_block on a %s takes one ```mermaid fence and nothing else", kind)
				}
			}
			if c.Type == "replace_block" {
				normalized = map[string]any{"type": "replace_block", "blockId": c.BlockID, "expectedText": c.ExpectedText, "blocks": blocks}
			} else {
				normalized = map[string]any{"type": "insert_block", "afterBlockId": c.AfterBlockID, "blocks": blocks}
			}
		case "remove_block":
			if kind != "note" {
				return nil, kindRefusal(c.Type, kind, materialOperations(kind))
			}
			normalized = map[string]any{"type": "remove_block", "blockId": c.BlockID, "expectedText": c.ExpectedText}
		case "update_block":
			// MCP only (its edit_document offers it); the chat's tool and its
			// "supported:" lines do not name it.
			if kind != "note" {
				return nil, kindRefusal(c.Type, kind, materialOperations(kind))
			}
			if strings.TrimSpace(c.BlockID) == "" {
				return nil, refusal(agenttools.ErrInvalidInput, "update_block needs block_id")
			}
			normalized = map[string]any{"type": "update_block", "blockId": c.BlockID, "block": c.Block, "remove": c.Remove}
		case "replace_card", "add_card", "remove_card":
			if kind != "flashcards" {
				return nil, kindRefusal(c.Type, kind, materialOperations(kind))
			}
			// A new card stops at the caps; a replaced side may keep what two
			// people's typing took past one, up to twice it, and the
			// collaboration server refuses growing it past the cap against
			// what the card held (`check_written`, Epo 2026-11-22).
			check := materialdoc.ValidateCardText
			if c.Type == "replace_card" {
				check = materialdoc.ValidateHeldCardText
			}
			if err := check(deref(c.Front), deref(c.Back)); err != nil {
				return nil, refusal(agenttools.ErrInvalidInput, "%s: %v", c.Type, err)
			}
			image, imageSet, err := c.cardVisual("image", c.Image)
			if err != nil {
				return nil, err
			}
			backImage, backImageSet, err := c.cardVisual("back_image", c.BackImage)
			if err != nil {
				return nil, err
			}
			film, filmSet, err := c.cardVisual("film", c.Film)
			if err != nil {
				return nil, err
			}
			backFilm, backFilmSet, err := c.cardVisual("back_film", c.BackFilm)
			if err != nil {
				return nil, err
			}
			if image != "" && film != "" || backImage != "" && backFilm != "" {
				return nil, refusal(agenttools.ErrInvalidInput, "a face holds one picture or film")
			}
			switch c.Type {
			case "replace_card":
				// A side it replaces names what it expects there; a side left out
				// and the card's visuals stay as the live set holds them (Epo
				// 2026-10-21), so typing since the inspection is kept.
				if c.Front != nil && c.ExpectedFront == nil {
					return nil, refusal(agenttools.ErrInvalidInput, "replace_card: send expected_front with front")
				}
				if c.Back != nil && c.ExpectedBack == nil {
					return nil, refusal(agenttools.ErrInvalidInput, "replace_card: send expected_back with back")
				}
				replace := map[string]any{"type": "replace_card", "cardId": c.CardID, "front": c.Front, "back": c.Back,
					"expectedFront": c.ExpectedFront, "expectedBack": c.ExpectedBack}
				// Missing keeps the visual, "" clears the named kind.
				if filmSet {
					replace["film"] = film
				}
				if backFilmSet {
					replace["backFilm"] = backFilm
				}
				if imageSet {
					replace["image"] = image
				}
				if backImageSet {
					replace["backImage"] = backImage
				}
				normalized = replace
			case "add_card":
				// An MCP save_flashcards names the card's id, derived from its call
				// so its cards chain in order and its result names them; the chat
				// names none and the id is minted.
				card := materialdoc.Card{ID: c.CardID, Front: deref(c.Front), Back: deref(c.Back)}
				if film != "" {
					card.Film = &materialdoc.CardFilm{FileID: film}
				}
				if backFilm != "" {
					card.BackFilm = &materialdoc.CardFilm{FileID: backFilm}
				}
				if image != "" {
					card.Image = &materialdoc.CardImage{AssetID: image}
				}
				if backImage != "" {
					card.BackImage = &materialdoc.CardImage{AssetID: backImage}
				}
				normalized = map[string]any{"type": "insert_child", "parentType": "flashcards", "afterNodeId": c.AfterCardID,
					"node": materialdoc.CardNode(card)}
			default:
				normalized = map[string]any{"type": "remove_child", "parentType": "flashcards", "nodeId": c.CardID}
			}
		case "replace_question", "add_question", "remove_question":
			if kind != "quiz" {
				return nil, kindRefusal(c.Type, kind, materialOperations(kind))
			}
			if c.Type != "add_question" && strings.TrimSpace(c.QuestionID) == "" {
				return nil, refusal(agenttools.ErrInvalidInput, "%s needs question_id", c.Type)
			}
			switch c.Type {
			case "remove_question":
				normalized = map[string]any{"type": "remove_child", "parentType": "quiz", "nodeId": c.QuestionID}
			default:
				question := c.Question
				if question == nil {
					return nil, refusal(agenttools.ErrInvalidInput, "%s needs a question", c.Type)
				}
				if c.Type == "replace_question" {
					question["id"] = c.QuestionID
				}
				node, err := materialdoc.QuizQuestionNode(question)
				if err == nil {
					err = questions.CheckCalculatedParts(question)
				}
				if err != nil {
					// The check's own words already say "invalid question".
					return nil, refusal(agenttools.ErrInvalidInput, "%v", err)
				}
				if c.Type == "replace_question" {
					normalized = map[string]any{"type": "replace_child", "parentType": "quiz", "nodeId": c.QuestionID, "node": node}
				} else {
					normalized = map[string]any{"type": "insert_child", "parentType": "quiz", "afterNodeId": c.AfterQuestionID, "node": node}
				}
			}
		default:
			return nil, refusal(agenttools.ErrUnsupportedOperation, "unsupported command %q", c.Type)
		}
		encoded, err := json.Marshal(normalized)
		if err != nil {
			return nil, err
		}
		out = append(out, encoded)
	}
	return out, nil
}

// normalizeTextCommands accepts replace_text for a text source; everything
// else is an explicit unsupported operation.
func normalizeTextCommands(raw []json.RawMessage) ([]json.RawMessage, error) {
	out := make([]json.RawMessage, 0, len(raw))
	for _, item := range raw {
		var c rawCommand
		if err := json.Unmarshal(item, &c); err != nil {
			return nil, refusal(agenttools.ErrInvalidInput, "invalid command: %v", err)
		}
		if c.Type != "replace_text" {
			return nil, kindRefusal(c.Type, "text file", textOperations)
		}
		encoded, err := json.Marshal(map[string]any{"type": "replace_text", "targetId": c.TargetID, "expectedText": c.ExpectedText, "text": c.Text})
		if err != nil {
			return nil, err
		}
		out = append(out, encoded)
	}
	return out, nil
}

// checkAgentCalculations holds an agent's new quiz to questions.CheckCalculatedParts;
// questions the store's own check refuses are left to it.
func checkAgentCalculations(raw json.RawMessage) error {
	var qs []map[string]any
	if json.Unmarshal(raw, &qs) != nil {
		return nil
	}
	for _, q := range qs {
		if err := questions.CheckCalculatedParts(q); err != nil {
			return refusal(agenttools.ErrInvalidInput, "%v", err)
		}
	}
	return nil
}
