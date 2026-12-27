package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/integrations"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type sourceUploadPolicyOutput struct {
	Body apimodel.SourceUploadPolicy
}

func (a *api) registerSourceUploads(api huma.API) {
	const tag = "Content"
	reg(api, http.MethodGet, "/api/source-upload-policy", "getSourceUploadPolicy", tag, "Get source upload policy", http.StatusOK, a.getSourceUploadPolicy)
	reg(api, http.MethodPost, "/api/workspaces/{id}/sources/import", "importSources", tag, "Queue sources from a connected drive", http.StatusAccepted, a.importSources)
	regWithMaxBody(api, http.MethodPost, "/api/workspaces/{id}/sources/import-inspect", "inspectSourceImports", tag, "Inspect sources selected from a connected drive", http.StatusOK, 64<<10, a.inspectSourceImports)
	reg(api, http.MethodGet, "/api/workspaces/{id}/sources/imports/{jobId}", "getSourceImport", tag, "Get source import status", http.StatusOK, a.getSourceImport)
	// The same with no workspace: standalone files (Epo 2026-10-27).
	reg(api, http.MethodPost, "/api/sources/import", "importStandaloneSources", tag, "Queue standalone sources from a connected drive", http.StatusAccepted,
		func(ctx context.Context, in *struct{ Body apimodel.ImportSourcesReq }) (*sourceImportOutput, error) {
			return a.importSources(ctx, &importSourcesInput{Body: in.Body})
		})
	regWithMaxBody(api, http.MethodPost, "/api/sources/import-inspect", "inspectStandaloneSourceImports", tag, "Inspect standalone sources selected from a connected drive", http.StatusOK, 64<<10,
		func(ctx context.Context, in *struct{ Body inspectSourceImportsReq }) (*inspectSourceImportsOutput, error) {
			return a.inspectSourceImports(ctx, &inspectSourceImportsInput{Body: in.Body})
		})
	reg(api, http.MethodGet, "/api/sources/imports/{jobId}", "getStandaloneSourceImport", tag, "Get standalone source import status", http.StatusOK,
		func(ctx context.Context, in *struct {
			JobID string `path:"jobId"`
		}) (*sourceImportStatusOutput, error) {
			return a.getSourceImport(ctx, &sourceImportStatusInput{JobID: in.JobID})
		})
}

type sourceUploadPolicyInput struct {
	WorkspaceID string `query:"workspaceId"`
}

func (a *api) getSourceUploadPolicy(
	ctx context.Context,
	in *sourceUploadPolicyInput,
) (*sourceUploadPolicyOutput, error) {
	if in.WorkspaceID != "" {
		if _, err := a.workspaceRead(ctx, in.WorkspaceID); err != nil {
			return nil, hErr(err)
		}
	}
	limits, err := a.s.PayerPlanLimits(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	maxBytes := limits.SourceFileBytes
	extensionsByKind := sourceupload.ExtensionsByKind()
	kindOrder := []store.FileKind{
		store.FilePDF,
		store.FileDoc,
		store.FileMD,
		store.FileImage,
		store.FileTxt,
		store.FileSheet,
		store.FileSlides,
		store.FileAudio,
		store.FileJson,
		store.FileFilm,
		store.FileUnknown,
	}
	textKinds := map[store.FileKind]bool{
		store.FileMD:   true,
		store.FileTxt:  true,
		store.FileJson: true,
	}
	kinds := make([]apimodel.SourceUploadKindPolicy, 0, len(kindOrder))
	for _, kind := range kindOrder {
		extensions := extensionsByKind[string(kind)]
		if extensions == nil {
			// unknown has none; the upload dialog reads every kind's array.
			extensions = []string{}
		}
		kinds = append(kinds, apimodel.SourceUploadKindPolicy{
			Kind:       kind,
			Extensions: extensions,
			Text:       textKinds[kind],
		})
	}

	parseModes := []apimodel.SourceUploadParseModePolicy{
		{
			Mode:        sourceupload.ParseModeFast,
			Extensions:  sourceupload.ParseExtensions(sourceupload.ParseModeFast),
			MaxBytes:    maxBytes,
			MaxPages:    a.cfg.ParseMaxPages,
			MaxOCRPages: a.cfg.ParseMaxOCRPages,
		},
		{
			Mode:       sourceupload.ParseModeNone,
			Extensions: []string{},
			MaxBytes:   maxBytes,
		},
	}
	rates, err := a.s.ActiveResourceRates(ctx, []string{
		store.ResourceDigitalParsePage,
		store.ResourceVLMIngestPage,
		store.ResourceAudioSecond,
	})
	if err != nil {
		return nil, hErr(err)
	}

	return &sourceUploadPolicyOutput{
		Body: apimodel.SourceUploadPolicy{
			Kinds:      kinds,
			ParseModes: parseModes,
			// An empty accept filter lets the native picker select unrecognized
			// formats. The server still owns the size cap and stores those as
			// kind=unknown with no ingest job.
			Accept:                       "",
			MaxBytes:                     maxBytes,
			ImageMaxBytes:                limits.ImageBytes,
			TextMaxBytes:                 limits.TextFileBytes,
			AllowNoExtension:             true,
			DigitalParsePageCreditMicros: rates[store.ResourceDigitalParsePage].CreditMicrosPerUnit,
			VLMIngestPageCreditMicros:    rates[store.ResourceVLMIngestPage].CreditMicrosPerUnit,
			AudioSecondCreditMicros:      rates[store.ResourceAudioSecond].CreditMicrosPerUnit,
			AudioMaxDurationSeconds:      sourceupload.AudioMaxDurationSeconds,
		},
	}, nil
}

type importSourcesInput struct {
	ID   string `path:"id"`
	Body apimodel.ImportSourcesReq
}

type sourceImportOutput struct {
	Body apimodel.ImportSourcesAccepted
}

type sourceImportStatusInput struct {
	ID    string `path:"id"`
	JobID string `path:"jobId"`
}

type sourceImportStatusOutput struct {
	Body apimodel.SourceImportStatus
}

// createSourceUpload opens one browser source upload (Epo 2026-12-02; see
// uploads.go): it checks the metadata, reserves the uploader's storage and
// answers the presigned PUT to the upload's pending key. A client id the
// uploader already sent returns its upload: the file it made, or a fresh link
// for one still open. An upload past the upload rate class is told when to
// send (uploadWait); every other refusal is a failed file of its batch at
// once, and the browser never retries a create itself (Q282). With ?check=1
// it runs the metadata and admission checks alone and answers 204: no batch,
// upload or class token is taken (an MCP upload link's checks when it is
// made; its PUT makes the upload, todo-mcp.md §5 row 19).
func (a *api) createSourceUpload(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("check") == "1" {
		if err := a.checkSourceUpload(w, r); err != nil {
			answerError(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var batch string
	start, status, err := a.startSourceUpload(w, r, &batch)
	if err != nil {
		answerError(w, r, err)
		if batch != "" && !isUploadWait(err) {
			a.failSourceBatchFile(r.Context(), batch)
		}
		return
	}
	writeJSON(w, status, start)
}

// startSourceUpload runs a create; batch names the batch a refusal counts in
// once its metadata opened it, and is cleared once a session exists, whose
// expiry counts it from then on (upload_sessions_settle_source_batch).
func (a *api) startSourceUpload(w http.ResponseWriter, r *http.Request, batch *string) (uploadStart, int, error) {
	ctx := r.Context()
	wsID := id(r)
	if a.blob == nil {
		return uploadStart{}, 0, errors.New("blob store not configured")
	}
	if err := a.assertSourceDestination(ctx, wsID); err != nil {
		return uploadStart{}, 0, err
	}
	limits, err := a.s.PayerPlanLimits(ctx, uid(r))
	if err != nil {
		return uploadStart{}, 0, err
	}
	var body apimodel.CreateSourceUploadReq
	if err := readUploadRequest(w, r, &body); err != nil {
		return uploadStart{}, 0, err
	}
	name, topicName, err := a.checkSourceMetadata(ctx, wsID, limits, &body, batch)
	if err != nil {
		return uploadStart{}, 0, err
	}
	dest := store.UploadDestination{
		WorkspaceID: wsID, AttemptID: body.AttemptID, HandInID: body.HandInID,
		TopicID: body.TopicID, TopicName: topicName,
	}
	if body.ClientUploadID != "" {
		if start, status, ok, err := a.reuseSourceUpload(ctx, uid(r), body, dest, batch); ok || err != nil {
			return start, status, err
		}
	}
	if err := a.admitSourceUpload(ctx, wsID, uid(r), &body, topicName); err != nil {
		return uploadStart{}, 0, err
	}
	if err := a.s.AssertOpenUploadRoom(ctx, uid(r)); err != nil {
		return uploadStart{}, 0, err
	}
	if err := a.takeUploadClass(ctx, uid(r)); err != nil {
		return uploadStart{}, 0, err
	}
	uploadID := randID("up")
	incoming, final := sourceObjectKeys(uploadID, name)
	if _, err := a.s.CreateUploadSession(ctx, store.NewUploadSession{
		ID: uploadID, WorkspaceID: wsID, CreatedBy: uid(r),
		TopicID: body.TopicID, TopicName: topicName, Hidden: body.Hidden, FilmDisplay: body.FilmDisplay,
		ObjectPath: incoming, FinalPath: final, Name: name, Kind: body.Kind,
		ContentType: body.ContentType, DeclaredSize: body.SizeBytes,
		ParseMode: body.ParseMode,
		ExpiresAt: time.Now().UTC().Add(uploadSessionTTL), BatchID: body.BatchID,
		AttemptID: body.AttemptID, HandInID: body.HandInID, ClientUploadID: body.ClientUploadID,
	}); err != nil {
		// Another create of the same file took its client id first: answered
		// as a reuse of that upload.
		if errors.Is(err, store.ErrUploadClientConflict) {
			if start, status, ok, err := a.reuseSourceUpload(ctx, uid(r), body, dest, batch); ok || err != nil {
				return start, status, err
			}
		}
		return uploadStart{}, 0, err
	}
	*batch = ""
	start, err := a.openUploadLink(ctx, uploadID, incoming, body.ContentType, body.SizeBytes)
	if err != nil {
		a.releaseUpload(ctx, uploadID)
		return uploadStart{}, 0, err
	}
	return start, http.StatusCreated, nil
}

// checkSourceUpload runs a create's checks with nothing opened: the metadata
// (no batch) and the admission, but not the open-upload cap, which the
// upload's own create counts when it is made.
func (a *api) checkSourceUpload(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	wsID := id(r)
	if err := a.assertSourceDestination(ctx, wsID); err != nil {
		return err
	}
	limits, err := a.s.PayerPlanLimits(ctx, uid(r))
	if err != nil {
		return err
	}
	var body apimodel.CreateSourceUploadReq
	if err := readUploadRequest(w, r, &body); err != nil {
		return err
	}
	_, topicName, err := a.checkSourceMetadata(ctx, wsID, limits, &body, nil)
	if err != nil {
		return err
	}
	return a.admitSourceUpload(ctx, wsID, uid(r), &body, topicName)
}

// reuseSourceUpload answers a create whose client id names an earlier upload
// of the same file to the same place (store.ReuseClientUpload): its file, or a
// fresh link for one still open (ok); with none, the create goes on.
func (a *api) reuseSourceUpload(
	ctx context.Context, actor string, body apimodel.CreateSourceUploadReq, dest store.UploadDestination, batch *string,
) (start uploadStart, status int, ok bool, err error) {
	reused, err := a.s.ReuseClientUpload(ctx, actor, body.ClientUploadID, dest, body.BatchID)
	switch {
	case err != nil:
		return uploadStart{}, 0, false, err
	case reused.File != nil:
		*batch = ""
		return uploadStart{File: reused.File}, http.StatusOK, true, nil
	case reused.Session != nil:
		*batch = ""
		u := reused.Session
		start, err := a.openUploadLink(ctx, u.ID, u.ObjectPath, u.ContentType, u.DeclaredSize)
		return start, http.StatusCreated, true, err
	}
	return uploadStart{}, 0, false, nil
}

// completeSourceUpload verifies an uploaded source and opens its file. It
// claims the upload first, so one complete of it runs at a time (another
// meanwhile is answered upload_completing); the object moves to its final key,
// where it must be the declared size and type, the checks that read bytes
// (Office, images, films) run on a read-back of it there, which also gives
// the SHA-256 the file records (Epo 2026-12-02: only what complete reads;
// ingest records the rest), and the file and its first job open in one
// transaction. A refused upload is released at once and its keys queued for
// the reaper, so no file row is made. A complete runs to its end once
// started, even if the browser leaves, so a committed file is never reported
// (and released) as failed; a later complete of the same upload returns the
// same file.
func (a *api) completeSourceUpload(w http.ResponseWriter, r *http.Request) {
	ctx := context.WithoutCancel(r.Context())
	file, err := a.finishSourceUpload(ctx, id(r), chi.URLParam(r, "uploadId"))
	if err != nil {
		answerError(w, r, err)
		return
	}
	writeJSON(w, http.StatusCreated, file)
}

func (a *api) finishSourceUpload(ctx context.Context, wsID, uploadID string) (store.File, error) {
	actor := userID(ctx)
	u, err := a.s.ClientUpload(ctx, uploadID, actor)
	if err != nil {
		return store.File{}, err
	}
	if u.WorkspaceID != wsID {
		return store.File{}, store.ErrNotFound
	}
	if u.Status != "pending" {
		// A completed upload replays its file; any other is ErrUploadState.
		return a.s.FinalizeUploadSession(ctx, actor, uploadID, "", "", a.parser)
	}
	if a.blob == nil {
		return store.File{}, errors.New("blob store not configured")
	}
	claim, err := a.s.ClaimUploadCompletion(ctx, uploadID, uploadCompleteLease())
	if errors.Is(err, store.ErrUploadState) {
		return a.s.FinalizeUploadSession(ctx, actor, uploadID, "", "", a.parser)
	}
	if err != nil {
		return store.File{}, err
	}
	file, err := a.verifySourceUpload(ctx, u)
	if err != nil {
		if err := a.s.ReleaseFailedUpload(context.WithoutCancel(ctx), uploadID, claim); err != nil {
			log.Printf("release failed upload %s: %v", uploadID, err)
		}
		return store.File{}, err
	}
	log.Printf("source upload stored upload=%s workspace=%s file=%s bytes=%d",
		uploadID, wsID, file.ID, u.DeclaredSize)
	return file, nil
}

func (a *api) verifySourceUpload(ctx context.Context, u store.UploadSession) (store.File, error) {
	if err := a.assertSourceDestination(ctx, u.WorkspaceID); err != nil {
		return store.File{}, err
	}
	limits, err := a.s.PayerPlanLimits(ctx, userID(ctx))
	if err != nil {
		return store.File{}, err
	}
	info, err := storeUpload(ctx, a.blob, u.ID, u.ObjectPath, u.FinalPath, u.DeclaredSize, u.ContentType)
	if err != nil {
		return store.File{}, err
	}
	if u.ReadPaper && u.Kind == string(store.FilePDF) {
		if err := checkPaperPDF(ctx, a.blob, u.FinalPath); err != nil {
			return store.File{}, err
		}
	}
	var sha string
	if sourceReadBack(u.Name, u.Kind) {
		spool, sum, err := readBackUpload(ctx, a.blob, u.ID, u.FinalPath, u.DeclaredSize)
		if err != nil {
			return store.File{}, err
		}
		defer dropSpool(spool)
		if err := checkSourceBytes(u.Name, u.Kind, limits.ImageBytes, spool, u.DeclaredSize); err != nil {
			return store.File{}, err
		}
		sha = sum
	}
	return a.s.FinalizeUploadSession(ctx, userID(ctx), u.ID, info.ETag, sha, a.parser)
}

// sourceReadBack is whether a complete reads the upload's bytes back: for the
// checks that read them (checkSourceBytes) and for a file with source
// sessions, whose SHA-256 every session names from its first open (Epo
// 2026-10-17).
func sourceReadBack(name, kind string) bool {
	return sourceBytesChecked(name, kind) || store.SourceEditFormat(name, kind) != ""
}

// cancelSourceUpload gives up the caller's open upload whose PUT failed or
// that the user removed while its bytes were sending: its reservation is
// released and its keys queued now rather than at its deadline, and its
// batch counts it as failed, or as removed with ?reason=removed (Epo
// 2026-10-22). A completed upload stays.
func (a *api) cancelSourceUpload(w http.ResponseWriter, r *http.Request) {
	u, err := a.s.ClientUpload(r.Context(), chi.URLParam(r, "uploadId"), uid(r))
	if err == nil && u.WorkspaceID != id(r) {
		err = store.ErrNotFound
	}
	if err != nil {
		answerError(w, r, err)
		return
	}
	reason := r.URL.Query().Get("reason")
	if reason != "" && reason != "removed" {
		answerError(w, r, huma.Error422UnprocessableEntity("validation failed"))
		return
	}
	if err := a.s.CancelUpload(r.Context(), u.ID, reason == "removed"); err != nil {
		answerError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// releaseUpload releases a failed upload's reservation and queues its keys
// for the reaper, which deletes them once nothing references them.
func (a *api) releaseUpload(ctx context.Context, uploadID string) {
	if err := a.s.MarkUploadExpired(context.WithoutCancel(ctx), uploadID); err != nil {
		log.Printf("release failed upload %s: %v", uploadID, err)
	}
}

// assertSourceDestination admits an upload into wsID for its editors, or with
// no workspace a standalone file the caller alone will own (Epo 2026-10-27);
// the reservation runs that account's lifecycle checks.
func (a *api) assertSourceDestination(ctx context.Context, wsID string) error {
	if wsID == "" {
		if userID(ctx) == "" {
			return store.ErrNotFound
		}
		return nil
	}
	return a.assertWorkspaceEditor(ctx, wsID)
}

func (a *api) openSourceBatch(ctx context.Context, wsID, source, batchID string, total int) error {
	err := a.s.OpenSourceBatch(ctx, batchID, wsID, userID(ctx), source, total)
	if errors.Is(err, store.ErrConflict) {
		return huma.Error409Conflict("batch id belongs to another submission")
	}
	return hErr(err)
}

func (a *api) failSourceBatchFile(ctx context.Context, batchID string) {
	if err := a.s.FailSourceBatchFile(context.WithoutCancel(ctx), batchID); err != nil {
		log.Printf("count refused source in batch %s: %v", batchID, err)
	}
}

// removeUnsentSource counts a file that the user removed from the transfer
// panel before its upload or import request was sent, or while it waited to
// send, as removed in its batch (Epo 2026-10-22), so the batch's notification
// neither waits for the idle sweep nor calls the file failed. The batch opens
// here when none of its files has reached the server yet.
func (a *api) removeUnsentSource(w http.ResponseWriter, r *http.Request) {
	if err := a.countRemovedSource(w, r); err != nil {
		answerError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (a *api) countRemovedSource(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	wsID := id(r)
	if err := a.assertSourceDestination(ctx, wsID); err != nil {
		return err
	}
	var body struct {
		Source string `json:"source"`
		Total  int    `json:"total"`
	}
	if err := readUploadRequest(w, r, &body); err != nil {
		return err
	}
	batch := chi.URLParam(r, "batchId")
	if !batchIDPattern.MatchString(batch) || (body.Source != "upload" && body.Source != "import") ||
		body.Total < 1 || body.Total > 10000 {
		return huma.Error422UnprocessableEntity("validation failed")
	}
	if err := a.openSourceBatch(ctx, wsID, body.Source, batch, body.Total); err != nil {
		return err
	}
	return a.s.RemoveSourceBatchFile(ctx, batch)
}

func errorStatus(err error) int {
	var status huma.StatusError
	if errors.As(err, &status) {
		return status.GetStatus()
	}
	return http.StatusInternalServerError
}

var (
	batchIDPattern        = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	clientUploadIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)
)

// standaloneHidden refuses "Hidden from members" on a file outside a
// workspace, which has no members to hide it from.
func standaloneHidden() error {
	return huma.Error400BadRequest("a file outside a workspace has no members to hide it from")
}

// checkSourceMetadata checks a source upload's metadata and opens its batch,
// filling in the inferred kind and parse mode and the default content type,
// and returns the trimmed file and topic names. batch names the upload's
// batch once it is open; a nil batch (a check) opens none.
func (a *api) checkSourceMetadata(
	ctx context.Context, wsID string, limits planlimits.Limits, body *apimodel.CreateSourceUploadReq, batch *string,
) (name, topicName string, err error) {
	// The bounds the JSON schema applied when the metadata was its own request.
	if !batchIDPattern.MatchString(body.BatchID) || body.BatchTotal < 1 || body.BatchTotal > 10000 ||
		body.EstimatedCreditMicros < 0 || body.DurationSeconds < 0 ||
		(body.ClientUploadID != "" && !clientUploadIDPattern.MatchString(body.ClientUploadID)) ||
		utf8.RuneCountInString(string(body.Name)) > fieldlimits.FileName ||
		utf8.RuneCountInString(string(body.TopicName)) > fieldlimits.TopicName {
		return "", "", huma.Error422UnprocessableEntity("validation failed")
	}
	if !fieldlimits.ValidFileName(string(body.Name)) {
		return "", "", invalidFileName()
	}
	if batch != nil {
		if err := a.openSourceBatch(ctx, wsID, "upload", body.BatchID, body.BatchTotal); err != nil {
			return "", "", err
		}
		*batch = body.BatchID
	}
	submission := body.AttemptID != "" || body.HandInID != ""
	if submission && batch != nil {
		if err := a.s.MarkPaperBatch(ctx, body.BatchID, userID(ctx)); err != nil {
			return "", "", err
		}
	}
	name = strings.TrimSpace(string(body.Name))
	topicName = strings.TrimSpace(string(body.TopicName))
	if name == "" {
		return "", "", huma.Error400BadRequest("file name is required")
	}
	if body.TopicID != nil && topicName != "" {
		return "", "", huma.Error400BadRequest("topicId and topicName cannot both be set")
	}
	if body.Hidden && wsID == "" {
		return "", "", standaloneHidden()
	}
	if body.Kind == "" {
		body.Kind = kindFromName(name)
	}
	if body.FilmDisplay != nil && body.Kind != string(store.FileFilm) {
		return "", "", huma.Error400BadRequest("only films have display settings")
	}
	// Nothing reads a hand-in's files.
	if body.HandInID != "" {
		body.ParseMode = sourceupload.ParseModeNone
	}
	if body.ParseMode == "" {
		body.ParseMode = sourceupload.DefaultParseMode(name, body.Kind)
	}
	// A submission's file has one cap on every plan (Epo 2026-11-25).
	maxBytes := limits.FileBytes(name)
	if submission {
		maxBytes = min(maxBytes, fieldlimits.SubmissionFileBytes)
	}
	if err := sourceupload.Validate(name, body.Kind, body.ParseMode, body.SizeBytes, maxBytes); err != nil {
		return "", "", huma.Error400BadRequest(err.Error())
	}
	if err := a.checkParsePages(body.ParseMode, body.PageCount); err != nil {
		return "", "", err
	}
	// The credit estimate needs an audio file's length: the browser refuses a
	// file it cannot read one for, and so does the server.
	if body.Kind == string(store.FileAudio) && body.DurationSeconds == 0 {
		return "", "", huma.Error400BadRequest("audio uploads need their duration")
	}
	if body.DurationSeconds > sourceupload.AudioMaxDurationSeconds {
		return "", "", huma.Error400BadRequest(fmt.Sprintf("audio uploads are at most %d hours", sourceupload.AudioMaxDurationSeconds/3600))
	}
	if submission && wsID != "" {
		return "", "", huma.Error400BadRequest("a paper's or hand-in's file goes in no workspace")
	}
	if body.AttemptID != "" && body.HandInID != "" {
		return "", "", huma.Error400BadRequest("a file goes in a paper or a hand-in, not both")
	}
	if wsID == "" && (body.TopicID != nil || topicName != "") {
		return "", "", huma.Error400BadRequest("a file outside a workspace has no topic")
	}
	if body.ContentType == "" {
		body.ContentType = "application/octet-stream"
	}
	if _, _, err := mime.ParseMediaType(body.ContentType); err != nil || strings.ContainsAny(body.ContentType, "\r\n") {
		return "", "", huma.Error400BadRequest("invalid content type")
	}
	return name, topicName, nil
}

// admitSourceUpload runs a new upload's admission checks before it waits for
// its upload rate class, so a refused upload never waits: the credits its
// parse needs, its topic and the reservation's gates (rolled back; the
// reservation gates again).
func (a *api) admitSourceUpload(ctx context.Context, wsID, actor string, body *apimodel.CreateSourceUploadReq, topicName string) error {
	name := strings.TrimSpace(string(body.Name))
	submission := body.AttemptID != "" || body.HandInID != ""
	// Credits never block handing in a paper (Epo 2026-11-08): its parse may then
	// fail, and its answers wait as No credits.
	if sourceupload.SpendsCredits(name, body.Kind, body.ParseMode) && !submission {
		if err := a.s.AssertCreditsForEstimate(ctx, actor, body.EstimatedCreditMicros); err != nil {
			return err
		}
	}
	if body.TopicID != nil {
		topicWorkspace, err := a.s.TopicWorkspaceID(ctx, *body.TopicID)
		if err != nil || topicWorkspace != wsID {
			return huma.Error400BadRequest("topic does not belong to this workspace")
		}
	}
	switch {
	case body.AttemptID != "":
		if err := a.s.AssertPaperUpload(ctx, body.AttemptID, actor, body.SizeBytes, time.Now()); err != nil {
			return err
		}
	case body.HandInID != "":
		if err := a.s.AssertHandInUpload(ctx, body.HandInID, actor, body.SizeBytes); err != nil {
			return err
		}
	default:
		if err := a.s.AssertSourceUploadRoom(ctx, wsID, actor, topicName, body.SizeBytes); err != nil {
			return err
		}
	}
	return nil
}

var errStoredSourceChanged = errors.New("uploaded object changed during completion")

// storedSourceSHA256 hashes a completed drive import's stored object once, for
// a file with source sessions (Office and text), so every session names its
// SHA-256 from the first open (Epo 2026-10-17); a file without them is not read
// (""). The gateway hashes the bytes itself rather than take a client's
// checksum, since the collaboration server checks every original it loads
// against this SHA; a browser upload's complete hashes its read-back.
func storedSourceSHA256(ctx context.Context, objects blob.Store, name, kind, path string, size int64) (string, error) {
	if store.SourceEditFormat(name, kind) == "" {
		return "", nil
	}
	body, err := objects.Open(ctx, path)
	if err != nil {
		return "", err
	}
	defer body.Close()
	return readerSHA256(body, size)
}

// readerSHA256 hashes a stored object's size bytes; one of another length
// answers errStoredSourceChanged.
func readerSHA256(body io.Reader, size int64) (string, error) {
	hash := sha256.New()
	read, err := io.Copy(hash, io.LimitReader(body, size+1))
	if err != nil {
		return "", err
	}
	if read != size {
		return "", errStoredSourceChanged
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

// promoteMatchingObject treats a matching stable object as success when another
// completion request wins the incoming-object promotion race.
func promoteMatchingObject(
	ctx context.Context,
	objects blob.Store,
	incomingPath, stablePath string,
	expectedSize int64,
	expectedContentType string,
	incoming blob.ObjectInfo,
) (blob.ObjectInfo, error) {
	if err := objects.Promote(ctx, incomingPath, stablePath); err != nil {
		stable, headErr := objects.Head(ctx, stablePath)
		if headErr != nil || stable.Size != expectedSize ||
			stable.ContentType == "" || stable.ContentType != expectedContentType {
			return blob.ObjectInfo{}, err
		}
		return stable, nil
	}
	return incoming, nil
}

func (a *api) importSources(ctx context.Context, in *importSourcesInput) (*sourceImportOutput, error) {
	if err := a.assertSourceDestination(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	if err := a.openSourceBatch(ctx, in.ID, "import", in.Body.BatchID, in.Body.BatchTotal); err != nil {
		return nil, err
	}
	out, err := a.queueSourceImports(ctx, in)
	// A refused request is a failed item of its batch. The browser retries
	// 408, 429 and 5xx (withSourceImportRequestRetry); an item whose retries
	// run out is left to the idle sweep.
	if status := errorStatus(err); err != nil && status < 500 &&
		status != http.StatusRequestTimeout && status != http.StatusTooManyRequests {
		a.failSourceBatchFile(ctx, in.Body.BatchID)
	}
	return out, err
}

// admitImport decides one imported file from its provider metadata: a
// refusal code (invalid_name by the upload's name rule, Q346; file_too_large
// past the per-file cap before any download, Q345; unsupported_file), or
// the size it reserves, its kind and its parse mode.
func admitImport(meta integrations.ImportFileMetadata, parseMode string, maxBytes int64) (code string, reserved int64, kind, mode string) {
	if !fieldlimits.ValidFileName(meta.Name) {
		return "invalid_name", 0, "", ""
	}
	if meta.Size != nil {
		reserved = *meta.Size
	} else if meta.ExportMIME != "" {
		reserved = min(maxBytes, integrations.GoogleExportMaxBytes())
	}
	if reserved < 0 || reserved > maxBytes {
		return "file_too_large", 0, "", ""
	}
	kind = integrations.KindFromName(meta.Name)
	// A film is checked as it is uploaded (checkSourceBytes); the import
	// worker does not check one, so a film comes from the user's device.
	if kind == string(store.FileFilm) {
		return "unsupported_file", 0, "", ""
	}
	mode = parseMode
	if mode == "" {
		mode = sourceupload.DefaultParseMode(meta.Name, kind)
	}
	if err := sourceupload.Validate(meta.Name, kind, mode, reserved, maxBytes); err != nil {
		return "unsupported_file", 0, "", ""
	}
	return "", reserved, kind, mode
}

func (a *api) queueSourceImports(ctx context.Context, in *importSourcesInput) (*sourceImportOutput, error) {
	actor := userID(ctx)
	wsID := in.ID
	if len(in.Body.FileIds) == 0 {
		return nil, huma.Error400BadRequest("provider and fileIds required")
	}
	topicName := strings.TrimSpace(string(in.Body.TopicName))
	in.Body.ParseMode = strings.ToLower(strings.TrimSpace(in.Body.ParseMode))
	if in.Body.TopicID != nil && topicName != "" {
		return nil, huma.Error400BadRequest("topicId and topicName cannot both be set")
	}
	if in.Body.Hidden && wsID == "" {
		return nil, standaloneHidden()
	}
	requestID := strings.TrimSpace(in.Body.RequestID)
	if requestID == "" {
		requestID = randID("ireq")
	}
	refs, err := integrations.ZipImportDriveIDs(in.Body.FileIds, in.Body.DriveIds)
	if err != nil {
		return nil, huma.Error400BadRequest(err.Error())
	}
	if in.Body.Provider != integrations.ProviderGoogle &&
		in.Body.Provider != integrations.ProviderMicrosoft {
		return nil, huma.Error400BadRequest("unknown provider")
	}
	for _, ref := range refs {
		if strings.TrimSpace(ref.ID) == "" {
			return nil, huma.Error400BadRequest("fileIds cannot contain empty ids")
		}
	}
	if in.Body.TopicID != nil && strings.TrimSpace(*in.Body.TopicID) == "" {
		return nil, huma.Error400BadRequest("topicId cannot be empty")
	}
	fingerprintBody, err := json.Marshal(struct {
		TopicID   *string
		TopicName string
		Hidden    bool
		ParseMode string
		Provider  string
		Refs      []integrations.ImportRef
	}{
		TopicID:   in.Body.TopicID,
		TopicName: topicName,
		Hidden:    in.Body.Hidden,
		ParseMode: in.Body.ParseMode,
		Provider:  in.Body.Provider,
		Refs:      refs,
	})
	if err != nil {
		return nil, hErr(err)
	}
	fingerprint := fmt.Sprintf("%x", sha256.Sum256(fingerprintBody))
	replayed, complete, err := a.s.BeginSourceImportRequest(
		ctx, actor, wsID, requestID, fingerprint,
	)
	if errors.Is(err, store.ErrImportIdempotencyConflict) {
		return nil, huma.Error409Conflict("source import request id was reused")
	}
	if err != nil {
		return nil, hErr(err)
	}
	if complete {
		var response apimodel.ImportSourcesAccepted
		if err := json.Unmarshal(replayed, &response); err != nil {
			return nil, hErr(err)
		}
		return &sourceImportOutput{Body: response}, nil
	}
	if a.cfg.PipelineSecret == "" {
		return nil, huma.Error503ServiceUnavailable("source import worker is not configured")
	}
	if wsID == "" && (in.Body.TopicID != nil || topicName != "") {
		return nil, huma.Error400BadRequest("a file outside a workspace has no topic")
	}
	if wsID != "" {
		if err := a.s.AssertWorkspaceFileRoom(ctx, wsID, len(refs)); err != nil {
			return nil, hErr(err)
		}
	}
	if in.Body.TopicID != nil {
		topicWorkspace, err := a.s.TopicWorkspaceID(ctx, *in.Body.TopicID)
		if err != nil || topicWorkspace != wsID {
			return nil, huma.Error400BadRequest("topic does not belong to this workspace")
		}
	}
	tok, err := integrations.ClerkAccessToken(ctx, actor, in.Body.Provider)
	if errors.Is(err, integrations.ErrNotConnected) {
		return nil, huma.Error400BadRequest(in.Body.Provider + " account not connected")
	}
	if err != nil {
		return nil, hErr(err)
	}
	limits, err := a.s.PayerPlanLimits(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	if a.blob == nil {
		return nil, huma.Error503ServiceUnavailable("blob store not configured")
	}

	rejected := make([]apimodel.SourceImportRejected, 0)
	pending := make([]store.NewSourceImport, 0, len(refs))
	needsCredits := false
	type metadataResult struct {
		meta integrations.ImportFileMetadata
		err  error
	}
	metadata := make([]metadataResult, len(refs))
	metadataSlots := make(chan struct{}, 4)
	var metadataWait sync.WaitGroup
	for index, ref := range refs {
		metadataWait.Add(1)
		go func() {
			defer metadataWait.Done()
			select {
			case metadataSlots <- struct{}{}:
				defer func() { <-metadataSlots }()
			case <-ctx.Done():
				metadata[index].err = ctx.Err()
				return
			}
			switch in.Body.Provider {
			case integrations.ProviderGoogle:
				metadata[index].meta, metadata[index].err =
					integrations.GetGoogleFileMetadata(ctx, tok, ref.ID)
			case integrations.ProviderMicrosoft:
				metadata[index].meta, metadata[index].err =
					integrations.GetMicrosoftFileMetadata(
						ctx, tok, ref.ID, ref.DriveID,
					)
			}
		}()
	}
	metadataWait.Wait()

	for index, ref := range refs {
		meta := metadata[index].meta
		if err := metadata[index].err; err != nil {
			if ctx.Err() != nil {
				return nil, hErr(ctx.Err())
			}
			if integrations.IsRetryableImportProviderError(err) ||
				(!errors.Is(err, integrations.ErrImportFileUnavailable) &&
					!errors.Is(err, integrations.ErrUnsupportedImportFile)) {
				return nil, huma.Error503ServiceUnavailable(
					"provider metadata is temporarily unavailable",
				)
			}
			code := "provider_file_unavailable"
			if errors.Is(err, integrations.ErrUnsupportedImportFile) {
				code = "unsupported_file"
			}
			rejected = append(rejected, apimodel.SourceImportRejected{
				FileID: ref.ID,
				Code:   code,
			})
			continue
		}
		meta.Name = strings.TrimSpace(meta.Name)
		maxBytes := limits.FileBytes(meta.Name)
		code, reservedSize, kind, mode := admitImport(meta, in.Body.ParseMode, maxBytes)
		if code != "" {
			rejected = append(rejected, apimodel.SourceImportRejected{
				FileID: ref.ID,
				Code:   code,
			})
			continue
		}
		contentType := strings.TrimSpace(meta.MIMEType)
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		if _, _, err := mime.ParseMediaType(contentType); err != nil ||
			strings.ContainsAny(contentType, "\r\n") {
			contentType = "application/octet-stream"
		}
		if sourceupload.SpendsCredits(meta.Name, kind, mode) {
			needsCredits = true
		}

		uploadID := randID("up")
		jobID := randID("imp")
		incoming, finalPath := sourceObjectKeys(uploadID, meta.Name)
		pending = append(pending, store.NewSourceImport{
			JobID: jobID,
			Upload: store.NewUploadSession{
				ID: uploadID, WorkspaceID: wsID, CreatedBy: actor,
				TopicID: in.Body.TopicID, TopicName: topicName, Hidden: in.Body.Hidden,
				ObjectPath: incoming,
				FinalPath:  finalPath,
				Name:       meta.Name, Kind: kind, ContentType: contentType,
				DeclaredSize: reservedSize, ParseMode: mode,
				// Four import attempts of CAPY_IMPORT_JOB_TIMEOUT fit inside an
				// hour; the upload sweeper then frees a reservation whose worker
				// died with its budget spent.
				ExpiresAt: time.Now().UTC().Add(time.Hour),
			},
			Provider: in.Body.Provider, ProviderFileID: ref.ID,
			ProviderDriveID: ref.DriveID, MaxBytes: maxBytes,
			IdempotencyKey: fmt.Sprintf("%s:%d", requestID, index),
			TraceID:        obs.TraceID(ctx),
		})
	}
	if needsCredits {
		// Imports stay on the plain exhaustion check; the 1.3× estimate
		// headroom applies to new uploads only (decision 2026-09-11).
		if err := a.s.AssertCreditsAvailable(ctx, actor); err != nil {
			return nil, hErr(err)
		}
	}
	jobs := make([]apimodel.SourceImportAccepted, 0, len(pending))
	for _, job := range pending {
		jobs = append(jobs, apimodel.SourceImportAccepted{
			JobID: job.JobID, UploadID: job.Upload.ID, Name: job.Upload.Name,
		})
	}
	response := apimodel.ImportSourcesAccepted{
		Jobs: jobs, Rejected: rejected,
	}
	encoded, err := json.Marshal(response)
	if err != nil {
		return nil, hErr(err)
	}
	stored, err := a.s.CreateSourceImportsAndCompleteRequest(
		ctx, actor, wsID, requestID, fingerprint, pending, in.Body.BatchID,
		len(rejected), encoded,
	)
	if errors.Is(err, store.ErrImportIdempotencyConflict) {
		return nil, huma.Error409Conflict("source import request id was reused")
	}
	if err != nil {
		return nil, hErr(err)
	}
	if err := json.Unmarshal(stored, &response); err != nil {
		return nil, hErr(err)
	}
	return &sourceImportOutput{Body: response}, nil
}

func (a *api) getSourceImport(
	ctx context.Context,
	in *sourceImportStatusInput,
) (*sourceImportStatusOutput, error) {
	if err := a.assertSourceDestination(ctx, in.ID); err != nil {
		return nil, hErr(err)
	}
	job, err := a.s.GetSourceImport(ctx, in.ID, userID(ctx), in.JobID)
	if err != nil {
		return nil, hErr(err)
	}
	return &sourceImportStatusOutput{Body: apimodel.SourceImportStatus{
		JobID: job.ID, Status: job.Status, Name: job.Name,
		FileID: job.FileID, ErrorCode: job.LastErrorCode, RemovedPictures: job.RemovedPictures,
	}}, nil
}

// checkParsePages refuses a fast parse the browser counted past the parser's
// page cap. The count is the client's claim; the parser enforces the cap on
// the real document either way.
func (a *api) checkParsePages(parseMode string, pages int) error {
	if pages < 0 {
		return huma.Error400BadRequest("pageCount must not be negative")
	}
	if parseMode == sourceupload.ParseModeFast && pages > a.cfg.ParseMaxPages {
		return huma.Error400BadRequest(fmt.Sprintf("fast parsing reads at most %d pages per file", a.cfg.ParseMaxPages))
	}
	return nil
}

// sourceMaxBytes is the per-file cap of the uploader's plan: the uploader
// pays (Sam 2026-10-18).
func (a *api) sourceMaxBytes(ctx context.Context, uploaderID string) (int64, error) {
	limits, err := a.s.PayerPlanLimits(ctx, uploaderID)
	if err != nil {
		return 0, err
	}
	return limits.SourceFileBytes, nil
}
