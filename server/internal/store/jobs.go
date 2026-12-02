package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

// createSourceWithJobTx inserts a source as 'pending' and enqueues its first
// pipeline stage in the caller's transaction. Document routes start as parse
// jobs; direct routes start as ingest jobs. The file stays pending until a
// worker starts it. Agent-created files land through here, with wsID "" as a
// standalone file of createdBy (an account chat's, Epo 2026-10-27).
// A file the chat agent made carries the library provenance it was written
// from; the quota gate counts that record with the bytes, as for a material.
func (s *Store) createSourceWithJobTx(ctx context.Context, tx pgx.Tx, wsID, createdBy, name, kind string, topicID *string, topicName string, sizeBytes int64, blobPath, parser, parseMode string, provenance *Provenance) (File, string, error) {
	processingPlan, err := sourceupload.BuildProcessingPlan(name, kind, parseMode)
	// Only an upload is converted: a legacy name has no route here, as before.
	if err != nil || processingPlan.Route == sourceupload.RouteStoreOnly || processingPlan.Route == sourceupload.RouteLegacyConvert {
		if err == nil {
			err = fmt.Errorf("file %q does not have an ingest route", name)
		}
		return File{}, "", err
	}
	var provenanceJSON []byte
	if provenance != nil {
		if provenanceJSON, err = json.Marshal(provenance); err != nil {
			return File{}, "", err
		}
	}

	// The creator pays (uploader pays).
	ownerID := createdBy
	_, err = s.lockFileEditorMutationTx(ctx, tx, wsID, ownerID, createdBy)
	if err != nil {
		return File{}, "", err
	}
	if wsID == "" && (topicID != nil || topicName != "") {
		return File{}, "", fmt.Errorf("%w: a standalone file has no topic", ErrNotFound)
	}
	if wsID != "" {
		if topicID, err = s.resolveUploadTopicID(ctx, tx, wsID, topicID, topicName); err != nil {
			return File{}, "", err
		}
	}
	if err := s.gateStorageTx(ctx, tx, ownerID, sizeBytes+int64(len(provenanceJSON))); err != nil {
		return File{}, "", err
	}
	// Standalone files have no file-count cap (Epo 2026-10-27).
	if wsID != "" {
		if err := s.gateWorkspaceFilesTx(ctx, tx, wsID, 1); err != nil {
			return File{}, "", err
		}
	}
	reservationID, err := s.beginIngestSpendTx(ctx, tx, createdBy, wsID)
	if err != nil {
		return File{}, "", err
	}
	fileID := uid("f")
	now := time.Now().UTC()
	if _, err := tx.Exec(ctx, `INSERT INTO files
		(id, workspace_id, user_id, created_by, topic_id, name, kind, size_bytes, added_at, status, parser, blob_path, parse_mode, provenance)
		VALUES ($1,NULLIF($2,''),$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11,$12,$13)`,
		fileID, wsID, ownerID, nullStr(createdBy), topicID, name, kind, sizeBytes, now, parser, blobPath, parseMode, provenanceJSON); err != nil {
		return File{}, "", err
	}
	if err := markCreatedTx(ctx, tx, createdBy, OpenFile, fileID); err != nil {
		return File{}, "", err
	}

	jobID := uid("job")
	payload, err := s.ingestJobPayload(ctx, tx, createdBy, map[string]any{
		"fileId": fileID, "workspaceId": wsID, "blobPath": blobPath, "kind": kind,
		"parser": parser, "parseMode": parseMode,
		"processingPlan": processingPlan,
		"sourceETag":     "",
		"sourceRevision": int64(1),
		"reservationId":  reservationID,
	})
	if err != nil {
		return File{}, "", err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO jobs (id, type, payload) VALUES ($1,$2,$3)`, jobID, initialPipelineJobType(processingPlan), payload); err != nil {
		return File{}, "", err
	}

	f := File{ID: fileID, WorkspaceID: wsID, TopicID: topicID, Name: name, Kind: FileKind(kind), SizeBytes: sizeBytes, AddedAt: now, Status: "pending", Indexed: false, HasBytes: blobPath != "", Revision: 1, Provenance: provenance}
	return f, jobID, nil
}

// AgentFileDraft is a file the chat agent made, a deck's PPTX, already in the
// blob store at BlobPath.
type AgentFileDraft struct {
	WorkspaceID, ActorUserID, Name, Kind string
	TopicID                              *string
	SizeBytes                            int64
	BlobPath, Parser, ParseMode          string
	Provenance                           *Provenance
	// ScopeFileNames is its made-from line, as on a material.
	ScopeFileNames []string
}

// CreateAgentFileOperation lands an agent's file the way an upload does (the
// editor check, the owner's quota, the files row and its ingest job) together
// with its durable receipt. created is false when the receipt already existed,
// so the caller removes the blob it put for nothing.
func (s *Store) CreateAgentFileOperation(ctx context.Context, draft AgentFileDraft, op AgentOperation) (AgentOperation, bool, error) {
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
	f, _, err := s.createSourceWithJobTx(ctx, tx, draft.WorkspaceID, draft.ActorUserID, draft.Name, draft.Kind,
		draft.TopicID, "", draft.SizeBytes, draft.BlobPath, draft.Parser, draft.ParseMode, draft.Provenance)
	if err != nil {
		return AgentOperation{}, false, err
	}
	if len(draft.ScopeFileNames) > 0 {
		if _, err := tx.Exec(ctx, `UPDATE files SET scope_file_names=$2 WHERE id=$1`, f.ID, draft.ScopeFileNames); err != nil {
			return AgentOperation{}, false, err
		}
	}
	// agent_operations.kind has no file kind; a deck is the agent's study
	// material, stored as a file.
	op.Kind = "create_material"
	op.Outcome = agenttools.OutcomeSucceeded
	op.Error = nil
	op.Effect = &agenttools.ResourceEffect{
		Operation:   agenttools.EffectCreated,
		OperationID: op.ID,
		Resource: agenttools.ResourceRef{
			Kind: agenttools.KindSourceFile, ID: f.ID, Title: f.Name, WorkspaceID: f.WorkspaceID,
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

// initialPipelineJobType: the parse coordinator claims the routes that call
// the parser (a parse, a legacy conversion); the ingest worker the rest.
func initialPipelineJobType(plan sourceupload.ProcessingPlan) string {
	if plan.Route == sourceupload.RouteDocumentParse || plan.Route == sourceupload.RouteLegacyConvert {
		return "parse"
	}
	return "ingest"
}

// beginFileJobSessionTx opens the session a file's first job spends on: the
// actor's ingest reservation, or, for a legacy conversion nothing parses
// afterwards (parsing off), a system session with no credit check and no
// ingest lease.
func (s *Store) beginFileJobSessionTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID string, plan sourceupload.ProcessingPlan, parseMode string) (string, error) {
	if plan.SystemPaid(parseMode) {
		return beginSystemIngestSessionTx(ctx, tx, actorID, workspaceID)
	}
	return s.beginIngestSpendTx(ctx, tx, actorID, workspaceID)
}

// legacyConvertFields adds what a conversion job carries beyond a parse job:
// its payer's Office picture cap, which the worker applies to the converted
// file as an import does (imageMaxBytes), and, on a system session, the
// marker that goes with one.
func (s *Store) legacyConvertFields(ctx context.Context, q rowQueryer, base map[string]any, plan sourceupload.ProcessingPlan, parseMode, payerID string) error {
	if plan.Route != sourceupload.RouteLegacyConvert {
		return nil
	}
	tier, err := s.effectivePlanTierForUser(ctx, q, payerID)
	if err != nil {
		return err
	}
	limits, err := s.PlanLimits(tier)
	if err != nil {
		return err
	}
	base["imageMaxBytes"] = limits.ImageBytes
	if plan.SystemPaid(parseMode) {
		base["paidBy"] = models.PaidBySystem
	}
	return nil
}

// fileJob names the stored bytes a file's pipeline job runs on, the open
// session it spends on, who it is billed to (actor) and who pays for the
// file's storage (payer).
type fileJob struct {
	actorID, payerID, workspaceID, fileID string
	blobPath, kind, parser, parseMode     string
	sourceETag, reservationID             string
	sourceRevision                        int64
}

// enqueueFileJobTx queues the job plan names for a file: a finalized upload's
// first job, and the parse that follows a legacy conversion.
func (s *Store) enqueueFileJobTx(ctx context.Context, tx pgx.Tx, j fileJob, plan sourceupload.ProcessingPlan) (string, error) {
	base := map[string]any{
		"fileId": j.fileID, "workspaceId": j.workspaceID, "blobPath": j.blobPath,
		"kind": j.kind, "parser": j.parser,
		"parseMode":      j.parseMode,
		"processingPlan": plan,
		"sourceETag":     j.sourceETag,
		"sourceRevision": j.sourceRevision,
		"reservationId":  j.reservationID,
	}
	if err := s.legacyConvertFields(ctx, tx, base, plan, j.parseMode, j.payerID); err != nil {
		return "", err
	}
	payload, err := s.ingestJobPayload(ctx, tx, j.actorID, base)
	if err != nil {
		return "", err
	}
	jobID := uid("job")
	_, err = tx.Exec(ctx, `INSERT INTO jobs (id, type, payload) VALUES ($1,$2,$3)`,
		jobID, initialPipelineJobType(plan), payload)
	return jobID, err
}

// FileBlob is a file's stored bytes: their object and the SHA-256 recorded for
// them at upload or publication ("" when none), the key of a device's copy.
type FileBlob struct {
	Path   string
	SHA256 string
	// What a download names the bytes by: the file's name, kind, size and
	// workspace (empty outside workspaces).
	Name        string
	Kind        FileKind
	SizeBytes   int64
	WorkspaceID string
}

// FileBlobPaths returns the source and the same object as a preview for PDFs.
// Office sources have no retained PDF. Either path is empty without stored bytes.
func (s *Store) FileBlobPaths(ctx context.Context, id string) (source FileBlob, preview string, err error) {
	var previewPath *string
	err = s.pool.QueryRow(ctx, `SELECT COALESCE(blob_path, ''), COALESCE(source_sha256, ''),
		CASE WHEN status='ready' THEN
			CASE WHEN kind='pdf' THEN blob_path END
		END,
		name, kind, size_bytes, COALESCE(workspace_id, '')
	FROM files WHERE id=$1 AND trashed_at IS NULL`, id).Scan(&source.Path, &source.SHA256, &previewPath,
		&source.Name, &source.Kind, &source.SizeBytes, &source.WorkspaceID)
	if isNoRows(err) {
		return FileBlob{}, "", ErrNotFound
	}
	if err != nil {
		return FileBlob{}, "", err
	}
	if previewPath != nil {
		preview = *previewPath
	}
	return source, preview, nil
}

// ErrIngestUnpinnable means an ingest job could not be given the identity it
// needs to be billed and priced, so the upload it belongs to must be refused.
var ErrIngestUnpinnable = errors.New("ingest cannot be enqueued without an actor and model pins")

// ingestJobPayload is the enqueue-time snapshot for an ingest job: the actor
// who will be billed, plus the ingest and captioning pins resolved now. The worker
// uses exactly those versions even if the live default is retargeted while the
// job sits in the queue.
//
// It returns an error rather than a best-effort payload, and every caller aborts
// its transaction on one. Both fields it guards are the difference between paid
// and free work: without actorUserId the worker has nobody to charge and settles
// nothing, and without the pins it would run on its own current defaults and
// settle at those rates. Enqueueing anyway meant the most expensive path in the
// product — document parsing, captions, embeddings, summaries — could run for free, and
// the more the registry was reconfigured the likelier that became. Refusing the
// upload is visible, retryable, and cheap by comparison.
//
// The embedding model is not snapshotted here: it belongs to the workspace
// (the workspace embedding provider/model/version pin), which the worker reads directly. A per-job
// copy could only ever agree with it or corrupt the workspace's vector space.
//
// Callers enqueue under workspace and account locks, so the rates are read on
// their transaction (q): a second pool connection could wait behind requests
// that are themselves waiting on those locks, and starve the pool.
func (s *Store) ingestJobPayload(ctx context.Context, q rowsQueryer, actorUserID string, base map[string]any) ([]byte, error) {
	if actorUserID == "" {
		return nil, fmt.Errorf("%w: no actor", ErrIngestUnpinnable)
	}
	base["actorUserId"] = actorUserID
	// A standalone file has no workspace pin: its job carries the retrieval
	// default of now, which a first ingest records on its owner-scoped content
	// (Epo 2026-10-27), as newWorkspaceEmbedding does for a new workspace.
	if ws, _ := base["workspaceId"].(string); ws == "" {
		delete(base, "workspaceId")
		embed, err := s.newWorkspaceEmbedding(ctx)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrIngestUnpinnable, err)
		}
		base["embeddingProviderSlug"] = embed.Pin.ProviderSlug
		base["embeddingModelSlug"] = embed.Pin.ModelSlug
		base["embeddingModelVersion"] = embed.Pin.Version
		base["embeddingDim"] = embed.Dim
	}
	if s.registry == nil {
		return nil, fmt.Errorf("%w: no model registry", ErrIngestUnpinnable)
	}
	ingest, captioning, err := s.registry.SnapshotIngest(ctx)
	if err != nil {
		eventID := obs.CaptureErr(ctx, err, map[string]string{"stage": "ingest_model_pin"})
		return nil, obs.WithEventID(fmt.Errorf("%w: %v", ErrIngestUnpinnable, err), eventID)
	}
	base["ingestProviderSlug"] = ingest.ProviderSlug
	base["ingestModelSlug"] = ingest.ModelSlug
	base["ingestModelVersion"] = ingest.Version
	base["captioningProviderSlug"] = captioning.ProviderSlug
	base["captioningModelSlug"] = captioning.ModelSlug
	base["captioningModelVersion"] = captioning.Version
	rates, err := activeResourceRates(ctx, q, ingestResourceKeys)
	if err != nil {
		eventID := obs.CaptureErr(ctx, err, map[string]string{"stage": "ingest_resource_rates"})
		return nil, obs.WithEventID(fmt.Errorf("%w: %v", ErrIngestUnpinnable, err), eventID)
	}
	base["resourceRates"] = rates
	return json.Marshal(base)
}

// RetryFileProcessing runs a failed file's processing again on its stored
// bytes, in the parse mode the owner picked ('none' just stores it). Only the
// owner retries and pays, as automatic reprocessing charges the owner; the
// automatic scheduler never retries a failed file unless it is partial (still
// indexed). A file that is not failed,
// has no bytes or already has a parse, ingest or source refresh job queued or
// running answers ErrConflict.
//
// A legacy Office file (.doc, .xls, .ppt) reruns its upload's own pipeline:
// the conversion, then its stored parse mode, whatever mode is asked. That
// holds for a failed one (its conversion failed, so it kept its name and
// bytes) and for the one ready file retried, a legacy file stored as uploaded
// (Convert to new Office format, Epo 2026-11-11). A ready hand-in is not: it
// keeps the bytes it was handed in with.
//
// A partial file (parts design Q1: failed and indexed, its alias on ready
// content of its current revision built on its own parse_mode's route) keeps
// its index and re-runs only its missing parts in that mode (Q8): unread pages
// (no pipeline_identity) parse again, without the page fee once the file
// parsed successfully (Q6); a missing descriptor alone is a partsOnly ingest
// job; with both parts present the file is set ready. The requested mode is
// no choice for a partial file, so 'none' cannot leave its served index
// unindexed. Anything else is a full retry.
func (s *Store) RetryFileProcessing(ctx context.Context, actorID, fileID, parseMode, parser string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var wsID, payerID string
	err = tx.QueryRow(ctx, `SELECT COALESCE(workspace_id, ''), user_id FROM files WHERE id=$1 AND trashed_at IS NULL`, fileID).Scan(&wsID, &payerID)
	if isNoRows(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	ownerID, err := s.lockFileEditorMutationTx(ctx, tx, wsID, payerID, actorID)
	if err != nil {
		return err
	}
	if actorID != ownerID {
		return ErrForbidden
	}
	var name, kind, status, blobPath, etag, mode string
	var revision int64
	var queued, indexed, ever, current, summarized, handIn bool
	var identity *string
	// Read under the file lock, so the job names the revision it runs on.
	// current: the alias serves ready content of the file's revision (every
	// revision bump drops or moves the alias and resets content_hash).
	err = tx.QueryRow(ctx, `SELECT f.name,f.kind,f.status,COALESCE(f.blob_path,''),COALESCE(f.source_etag,''),f.revision,f.indexed,f.parse_mode,f.ever_parsed_successfully,
		EXISTS(SELECT 1 FROM jobs WHERE payload->>'fileId'=$1 AND type IN ('parse','ingest','source_refresh') AND status IN ('pending','running')),
		rc.id IS NOT NULL,rc.pipeline_identity,EXISTS(SELECT 1 FROM rag_content_summaries s WHERE s.content_id=rc.id),
		f.hand_in_assignment_id IS NOT NULL
		FROM files f
		LEFT JOIN rag_file_contents fc ON fc.file_id=f.id
		LEFT JOIN rag_contents rc ON rc.id=fc.content_id AND rc.status='ready' AND rc.content_hash=f.content_hash
		WHERE f.id=$1 AND f.trashed_at IS NULL FOR UPDATE OF f`, fileID).Scan(&name, &kind, &status, &blobPath, &etag, &revision, &indexed, &mode, &ever, &queued, &current, &identity, &summarized, &handIn)
	if isNoRows(err) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	// The one ready file retried: an unconverted legacy Office file that is
	// no hand-in.
	legacy := sourceupload.ConvertsLegacy(name)
	convert := status == string(FileReady) && legacy && !handIn
	if (status != string(FileFailed) && !convert) || blobPath == "" || queued {
		return ErrConflict
	}
	// The requested mode is no choice for a legacy file.
	if legacy {
		parseMode = mode
	}
	plan, err := sourceupload.BuildProcessingPlan(name, kind, parseMode)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrParseModeUnsupported, err)
	}
	// A processed store-only upload keeps parse_mode 'none' but was parsed
	// fast (see reprocessTx, queueCloneIngestTx).
	if mode == sourceupload.ParseModeNone && ever {
		mode = sourceupload.ParseModeFast
	}
	own, partial := partialRetryPlan(name, kind, mode, identity)
	partial = partial && indexed && current
	if partial && identity != nil && summarized {
		if _, err = tx.Exec(ctx, `UPDATE files SET status='ready' WHERE id=$1`, fileID); err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	if !partial && plan.Route == sourceupload.RouteStoreOnly {
		_, err = tx.Exec(ctx, `UPDATE files SET status='ready',indexed=false,parse_mode=$2 WHERE id=$1`, fileID, parseMode)
		if err != nil {
			return err
		}
		return tx.Commit(ctx)
	}
	jobType := initialPipelineJobType(plan)
	base := map[string]any{
		"fileId": fileID, "workspaceId": wsID, "blobPath": blobPath, "kind": kind,
		"parser": parser, "parseMode": parseMode, "processingPlan": plan,
		"sourceETag": etag, "sourceRevision": revision,
	}
	if partial {
		base["parseMode"], base["processingPlan"] = mode, own
		jobType = initialPipelineJobType(own)
		if identity == nil {
			base["parseFee"] = !ever
		} else {
			base["partsOnly"] = true
			jobType = "ingest"
		}
	}
	reservation, err := s.beginFileJobSessionTx(ctx, tx, ownerID, wsID, plan, parseMode)
	if err != nil {
		return err
	}
	base["reservationId"] = reservation
	if err := s.legacyConvertFields(ctx, tx, base, plan, parseMode, payerID); err != nil {
		return err
	}
	payload, err := s.ingestJobPayload(ctx, tx, ownerID, base)
	if err != nil {
		return err
	}
	if _, err = tx.Exec(ctx, `INSERT INTO jobs(id,type,payload) VALUES($1,$2,$3)`, uid("job"), jobType, payload); err != nil {
		return err
	}
	if partial {
		_, err = tx.Exec(ctx, `UPDATE files SET status='pending' WHERE id=$1`, fileID)
	} else {
		_, err = tx.Exec(ctx, `UPDATE files SET status='pending',indexed=false,parse_mode=$2 WHERE id=$1`, fileID, parseMode)
	}
	if err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// partialRetryPlan is the plan a partial file re-runs its missing parts on:
// its own parse_mode's, when the alias content was built on that route. The
// pipeline names the route second in pipeline_identity ("plan-v2:fast:…",
// "plan-v2:direct:…", worker._pipeline_identity); content with unread pages
// has none.
func partialRetryPlan(name, kind, mode string, identity *string) (sourceupload.ProcessingPlan, bool) {
	plan, err := sourceupload.BuildProcessingPlan(name, kind, mode)
	if err != nil || plan.Route == sourceupload.RouteStoreOnly {
		return plan, false
	}
	if identity == nil {
		return plan, true
	}
	route := "direct"
	if plan.Route == sourceupload.RouteDocumentParse {
		route = plan.ParserRoute
	}
	parts := strings.SplitN(*identity, ":", 3)
	return plan, len(parts) == 3 && parts[1] == route
}
