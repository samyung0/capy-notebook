package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"
)

var ErrStorageQuotaExceeded = errors.New("storage quota exceeded")

// QuotaExceededError contains the values used by the creation gate. The
// effective used value includes material deltas that have not yet been folded
// into user_storage.used_bytes.
type QuotaExceededError struct {
	UserID         string
	UsedBytes      int64
	ReservedBytes  int64
	RequestedBytes int64
	LimitBytes     int64
	PlanTier       PlanTier
}

func (e *QuotaExceededError) Error() string {
	return fmt.Sprintf(
		"%s: used=%d reserved=%d requested=%d limit=%d",
		ErrStorageQuotaExceeded,
		e.UsedBytes,
		e.ReservedBytes,
		e.RequestedBytes,
		e.LimitBytes,
	)
}

func (e *QuotaExceededError) Unwrap() error { return ErrStorageQuotaExceeded }

var ErrFileLimitExceeded = errors.New("workspace file limit exceeded")

// FileLimitExceededError is the counterpart of QuotaExceededError for the
// per-workspace file count (LLM context bound) and the per-request batch cap.
// Kind is "workspace" or "batch".
type FileLimitExceededError struct {
	WorkspaceID string
	Used        int
	Reserved    int
	Requested   int
	Limit       int
	Kind        string
}

func (e *FileLimitExceededError) Error() string {
	return fmt.Sprintf(
		"%s: kind=%s used=%d reserved=%d requested=%d limit=%d",
		ErrFileLimitExceeded,
		e.Kind,
		e.Used,
		e.Reserved,
		e.Requested,
		e.Limit,
	)
}

func (e *FileLimitExceededError) Unwrap() error { return ErrFileLimitExceeded }

func (e *FileLimitExceededError) Code() string {
	if e.Kind == "batch" {
		return "files_batch_exceeded"
	}
	return "files_limit_exceeded"
}

// FileTooLargeError refuses a file past the per-file cap (plan FileBytes) of
// the account that pays for it, as an upload is refused. Text: the cap was the
// flat text cap.
type FileTooLargeError struct {
	LimitBytes int64
	Text       bool
	// Name is the file's, when the request named another item (a question's
	// film, picture or clip).
	Name string
}

func (e *FileTooLargeError) Error() string {
	return fmt.Sprintf("file larger than the plan's %d-byte per-file cap", e.LimitBytes)
}

type StorageUsage struct {
	UserID        string   `json:"userId"`
	UsedBytes     int64    `json:"storageUsedBytes"`
	ReservedBytes int64    `json:"storageReservedBytes"`
	LimitBytes    int64    `json:"storageLimitBytes"`
	PlanTier      PlanTier `json:"planTier"`
}

func (s *Store) effectivePlanTierForUser(
	ctx context.Context,
	q rowQueryer,
	userID string,
) (PlanTier, error) {
	tier, _, err := s.effectiveSubscriptionStateForUser(ctx, q, userID)
	return tier, err
}

func (s *Store) effectiveSubscriptionStateForUser(
	ctx context.Context,
	q rowQueryer,
	userID string,
) (PlanTier, SubscriptionStatus, error) {
	var tier PlanTier
	var status SubscriptionStatus
	err := q.QueryRow(ctx, `SELECT CASE
		WHEN u.plan_override IS NOT NULL THEN u.plan_override
		WHEN NOT EXISTS(SELECT 1 FROM user_subscriptions any_sub
			WHERE any_sub.user_id=u.id) THEN u.plan_tier
		ELSE COALESCE((SELECT live.plan_tier FROM user_subscriptions live
			WHERE live.user_id=u.id AND live.status IN `+entitlingStatuses+`
				AND (live.current_period_end IS NULL OR live.current_period_end > now() - `+renewalTolerance+`)
			ORDER BY (live.plan_tier='pro') DESC,
				live.current_period_end DESC NULLS FIRST LIMIT 1), 'free')
		END,
		CASE
		WHEN NOT EXISTS(SELECT 1 FROM user_subscriptions any_sub
			WHERE any_sub.user_id=u.id) THEN u.subscription_status
		ELSE COALESCE((SELECT live.status FROM user_subscriptions live
			WHERE live.user_id=u.id AND live.status IN `+entitlingStatuses+`
				AND (live.current_period_end IS NULL OR live.current_period_end > now() - `+renewalTolerance+`)
			ORDER BY (live.plan_tier='pro') DESC,
				live.current_period_end DESC NULLS FIRST LIMIT 1), 'canceled')
		END
		FROM users u
		WHERE u.id=$1`, userID).Scan(&tier, &status)
	if isNoRows(err) {
		return "", "", ErrNotFound
	}
	return tier, status, err
}

func storageJSONSizeTx(ctx context.Context, tx pgx.Tx, content string) (int64, error) {
	var size int64
	err := tx.QueryRow(
		ctx,
		`SELECT octet_length($1::jsonb::text)`,
		content,
	).Scan(&size)
	return size, err
}

func (s *Store) storageOwnerTx(ctx context.Context, tx pgx.Tx, workspaceID string) (string, error) {
	var ownerID string
	// Workspace-scoped writes, ownership transfer and deletion all take this
	// row first. Besides making the storage owner immutable for the transaction,
	// the exclusive lock lets file-count gates reuse the row without a lock
	// upgrade that can deadlock against transfer.
	err := tx.QueryRow(ctx, `SELECT user_id FROM workspaces WHERE id=$1 FOR UPDATE`, workspaceID).Scan(&ownerID)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return ownerID, err
}

// lockWorkspaceKeyShareTx holds a workspace against its writers and teardown,
// which take its row FOR UPDATE and then accounts and rows, for a write that is
// not a workspace write but whose foreign keys key-share that row anyway. It goes
// first: taken later, by a foreign key, it waits on a writer that may be waiting
// for the account or row already held. KEY SHARE conflicts with FOR UPDATE alone,
// so these writes never wait on each other.
func lockWorkspaceKeyShareTx(ctx context.Context, tx pgx.Tx, workspaceID string) error {
	if workspaceID == "" {
		return nil
	}
	_, err := tx.Exec(ctx, `SELECT 1 FROM workspaces WHERE id=$1 FOR KEY SHARE`, workspaceID)
	return err
}

// lockWorkspaceMutationTx is the common final-admission boundary for an
// authenticated workspace mutation. It makes ownership immutable, then locks
// the actor and storage owner in stable ID order so suspension/deletion cannot
// commit while the mutation is still in flight. also names further accounts
// the write charges (an item's payer, uploader pays) for the same ordered
// batch. A locked owner's workspace is not found for any other actor
// (HideOtherAccountLock).
func (s *Store) lockWorkspaceMutationTx(
	ctx context.Context,
	tx pgx.Tx,
	workspaceID, actorID string,
	also ...string,
) (string, error) {
	ownerID, err := s.storageOwnerTx(ctx, tx, workspaceID)
	if err != nil {
		return "", err
	}
	if actorID == "" {
		actorID = ownerID
	}
	if err := s.lockAccountSessionsTx(ctx, tx, append([]string{ownerID, actorID}, also...)...); err != nil {
		return "", HideOtherAccountLock(err, actorID)
	}
	return ownerID, nil
}

// lockWorkspacePayerTx admits a payer trashing or purging an item it pays for
// in wsID, which it need not be able to open (Sam 2026-10-18, also while the
// workspace owner is suspended or being deleted, Sam 2026-10-19). Only the
// payer's own account must be live; the workspace row serializes it with the
// owner's purge, which deletes the workspace.
func (s *Store) lockWorkspacePayerTx(ctx context.Context, tx pgx.Tx, workspaceID, payerID string) (string, error) {
	ownerID, err := s.storageOwnerTx(ctx, tx, workspaceID)
	if err != nil {
		return "", err
	}
	if err := s.lockAccountSessionsTx(ctx, tx, payerID); err != nil {
		return "", err
	}
	return ownerID, nil
}

// lockWorkspaceEditorMutationTx adds the content permission check required by
// workspace mutations, and refuses the edit when the actor is frozen (or
// otherwise cannot edit). The owner's frozen state narrows only what the
// owner pays for (uploader pays, Sam 2026-10-18).
func (s *Store) lockWorkspaceEditorMutationTx(
	ctx context.Context,
	tx pgx.Tx,
	workspaceID, actorID string,
	also ...string,
) (string, error) {
	ownerID, err := s.lockWorkspaceEditorRecoveryTx(ctx, tx, workspaceID, actorID, also...)
	if err != nil {
		return "", err
	}
	if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
		return "", err
	}
	return ownerID, nil
}

// lockFileEditorMutationTx is lockWorkspaceEditorMutationTx in a file's
// scope: a standalone file ("" workspace) admits only its payer, who is its
// owner, under the same account and frozen checks.
func (s *Store) lockFileEditorMutationTx(ctx context.Context, tx pgx.Tx, workspaceID, payerID, actorID string) (string, error) {
	if workspaceID != "" {
		return s.lockWorkspaceEditorMutationTx(ctx, tx, workspaceID, actorID)
	}
	if actorID == "" || actorID != payerID {
		return "", ErrNotFound
	}
	if err := s.lockAccountSessionsTx(ctx, tx, actorID); err != nil {
		return "", err
	}
	if err := s.assertEditableTx(ctx, tx, actorID); err != nil {
		return "", err
	}
	return actorID, nil
}

// lockWorkspaceEditorRecoveryTx is the editor admission for the deletions a
// frozen account keeps. The workspace row is already locked before the role
// read, so a concurrent demotion, removal or sharing change either happens
// before this check and is observed, or waits until this transaction commits.
func (s *Store) lockWorkspaceEditorRecoveryTx(
	ctx context.Context,
	tx pgx.Tx,
	workspaceID, actorID string,
	also ...string,
) (string, error) {
	if actorID == "" {
		return "", ErrNotFound
	}
	ownerID, err := s.lockWorkspaceMutationTx(ctx, tx, workspaceID, actorID, also...)
	if err != nil {
		return "", err
	}
	_, role, err := workspaceRoles(ctx, tx, actorID, workspaceID)
	if err != nil {
		return "", err
	}
	if role == "" {
		return "", ErrNotFound
	}
	if !RoleCanEdit(role) {
		return "", ErrForbidden
	}
	return ownerID, nil
}

// lockWorkspaceMemberEditorTx is the settings counterpart: the same locks,
// but the check reads persisted membership so a share-role editor cannot
// rename, retag or reshare the workspace.
func (s *Store) lockWorkspaceMemberEditorTx(
	ctx context.Context,
	tx pgx.Tx,
	workspaceID, actorID string,
) (string, error) {
	if actorID == "" {
		return "", ErrNotFound
	}
	ownerID, err := s.lockWorkspaceMutationTx(ctx, tx, workspaceID, actorID)
	if err != nil {
		return "", err
	}
	member, _, err := workspaceRoles(ctx, tx, actorID, workspaceID)
	if err != nil {
		return "", err
	}
	if !RoleCanEdit(member) {
		return "", ErrForbidden
	}
	return ownerID, nil
}

func (s *Store) ensureStorageRowTx(ctx context.Context, tx pgx.Tx, userID string) error {
	if userID == "" {
		return ErrNotFound
	}
	_, err := tx.Exec(ctx, `INSERT INTO user_storage (user_id)
		VALUES ($1) ON CONFLICT (user_id) DO NOTHING`, userID)
	return err
}

func (s *Store) lockStorageRowTx(
	ctx context.Context,
	tx pgx.Tx,
	userID string,
) error {
	if err := s.ensureStorageRowTx(ctx, tx, userID); err != nil {
		return err
	}
	var lockedUserID string
	return tx.QueryRow(
		ctx,
		`SELECT user_id FROM user_storage WHERE user_id=$1 FOR UPDATE`,
		userID,
	).Scan(&lockedUserID)
}

func (s *Store) lockedStorageUsageTx(
	ctx context.Context,
	tx pgx.Tx,
	userID string,
) (tier PlanTier, usage StorageUsage, err error) {
	if err = s.ensureStorageRowTx(ctx, tx, userID); err != nil {
		return
	}
	tier, err = s.effectivePlanTierForUser(ctx, tx, userID)
	if err != nil {
		return
	}
	var baseUsed, reserved, pending int64
	err = tx.QueryRow(ctx, `SELECT used_bytes, reserved_bytes
		FROM user_storage WHERE user_id=$1 FOR UPDATE`, userID).
		Scan(&baseUsed, &reserved)
	if err != nil {
		return
	}
	err = tx.QueryRow(ctx, `SELECT COALESCE(sum(delta_bytes), 0)
		FROM user_storage_deltas WHERE user_id=$1`, userID).Scan(&pending)
	if err != nil {
		return
	}
	limits, limitsErr := s.PlanLimits(tier)
	if limitsErr != nil {
		err = limitsErr
		return
	}
	usage = StorageUsage{
		UserID:        userID,
		UsedBytes:     baseUsed + pending,
		ReservedBytes: reserved,
		LimitBytes:    limits.StorageBytes,
		PlanTier:      tier,
	}
	return
}

// unlockedStorageUsageTx reads the same effective usage without taking the
// counter-row lock or provisioning a missing row. Lifecycle and reporting reads
// use it; only the creation gate needs the lock, and account state is resolved
// on every authenticated request, so locking there would serialize a user's
// entire request stream behind one row.
func (s *Store) unlockedStorageUsage(
	ctx context.Context,
	q rowQueryer,
	userID string,
) (usage StorageUsage, err error) {
	tier, err := s.effectivePlanTierForUser(ctx, q, userID)
	if err != nil {
		return usage, err
	}
	var baseUsed, reserved, pending int64
	err = q.QueryRow(ctx, `SELECT COALESCE(st.used_bytes, 0),
			COALESCE(st.reserved_bytes, 0),
			COALESCE((SELECT sum(delta_bytes) FROM user_storage_deltas d
				WHERE d.user_id = u.id), 0)
		FROM users u
		LEFT JOIN user_storage st ON st.user_id = u.id
		WHERE u.id=$1`, userID).Scan(&baseUsed, &reserved, &pending)
	if isNoRows(err) {
		return usage, ErrNotFound
	}
	if err != nil {
		return usage, err
	}
	limits, err := s.PlanLimits(tier)
	if err != nil {
		return usage, err
	}
	return StorageUsage{
		UserID:        userID,
		UsedBytes:     baseUsed + pending,
		ReservedBytes: reserved,
		LimitBytes:    limits.StorageBytes,
		PlanTier:      tier,
	}, nil
}

// gateStorageTx serializes creation decisions on the user's counter row.
// Resource triggers update used_bytes after the gate succeeds in the same
// transaction, so a concurrent creation cannot pass the check twice.
func (s *Store) gateStorageTx(ctx context.Context, tx pgx.Tx, userID string, requested int64) error {
	if requested < 0 {
		return fmt.Errorf("negative storage request: %d", requested)
	}
	// Lock the account before lifecycle and quota reads. Account deletion and
	// subscription projection take the same row lock, so neither transition can
	// commit between admission and the resource write. A grace account passes
	// the lifecycle check and fails the quota check below, since it is over the
	// Free limit its lapse applies.
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return err
	}
	status, err := s.accountAccess(ctx, tx, userID)
	if err != nil {
		return err
	}
	if err := status.Err(); err != nil {
		return err
	}
	tier, usage, err := s.lockedStorageUsageTx(ctx, tx, userID)
	if err != nil {
		return err
	}
	if usage.UsedBytes+usage.ReservedBytes+requested > usage.LimitBytes {
		return &QuotaExceededError{
			UserID:         userID,
			UsedBytes:      usage.UsedBytes,
			ReservedBytes:  usage.ReservedBytes,
			RequestedBytes: requested,
			LimitBytes:     usage.LimitBytes,
			PlanTier:       tier,
		}
	}
	return nil
}

// gateStorageGrowthTx is gateStorageTx for a transaction that already wrote
// and freed userID's bytes since before was read: what it added on balance
// must fit, and one that added nothing passes at any usage.
func (s *Store) gateStorageGrowthTx(ctx context.Context, tx pgx.Tx, userID string, before StorageUsage) error {
	_, now, err := s.lockedStorageUsageTx(ctx, tx, userID)
	if err != nil || now.UsedBytes <= before.UsedBytes {
		return err
	}
	err = s.gateStorageTx(ctx, tx, userID, 0)
	if over := (*QuotaExceededError)(nil); errors.As(err, &over) {
		over.UsedBytes, over.RequestedBytes = before.UsedBytes, now.UsedBytes-before.UsedBytes
	}
	return err
}

// admitAccountTx admits an assignment answer's bytes (a drawing, a paper's
// file) with no quota check: storage never blocks attempting or submitting,
// and a frozen account still attempts and submits, an answer being no material
// it edits (Epo 2026-11-08, O4). Its bytes still count, putting the account over
// quota as any other overshoot does; only a locked account is refused.
func (s *Store) admitAccountTx(ctx context.Context, tx pgx.Tx, userID string) error {
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return err
	}
	status, err := s.accountAccess(ctx, tx, userID)
	if err != nil {
		return err
	}
	return status.MutateErr()
}

func (s *Store) reserveStorageTx(ctx context.Context, tx pgx.Tx, userID string, requested int64) error {
	if err := s.gateStorageTx(ctx, tx, userID, requested); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE user_storage
		SET reserved_bytes=reserved_bytes+$2, updated_at=now()
		WHERE user_id=$1`, userID, requested)
	return err
}

func (s *Store) lockWorkspaceOwnerPlanTx(
	ctx context.Context,
	tx pgx.Tx,
	workspaceID string,
) (PlanTier, error) {
	var ownerID string
	err := tx.QueryRow(ctx, `SELECT w.user_id
		FROM workspaces w WHERE w.id=$1 FOR UPDATE OF w`, workspaceID).Scan(&ownerID)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	return s.effectivePlanTierForUser(ctx, tx, ownerID)
}

func (s *Store) workspaceFileUsageTx(ctx context.Context, tx pgx.Tx, workspaceID string) (files, reserved int, err error) {
	err = tx.QueryRow(ctx, `SELECT count(*) FROM files WHERE workspace_id=$1`, workspaceID).Scan(&files)
	if err != nil {
		return
	}
	err = tx.QueryRow(ctx, `
		SELECT count(*) FROM upload_sessions
		WHERE workspace_id=$1 AND target='source' AND status='pending' AND expires_at > now()`,
		workspaceID).Scan(&reserved)
	return
}

// gateWorkspaceFilesTx enforces the per-workspace file cap and the per-request
// batch cap. requested is the number of files this write wants to add. Open
// unexpired source upload sessions count as reserved slots so concurrent
// session creates cannot all pass a check against 99.
func (s *Store) gateWorkspaceFilesTx(ctx context.Context, tx pgx.Tx, workspaceID string, requested int) error {
	return s.gateWorkspaceFileCountTx(ctx, tx, workspaceID, requested, true)
}

// gateWorkspaceFileTotalTx is gateWorkspaceFilesTx without the batch cap, an
// upload's: a single clone's film copies count toward the workspace's total
// alone (Epo 2026-12-22, FC-L1), as a workspace clone's files do.
func (s *Store) gateWorkspaceFileTotalTx(ctx context.Context, tx pgx.Tx, workspaceID string, requested int) error {
	return s.gateWorkspaceFileCountTx(ctx, tx, workspaceID, requested, false)
}

func (s *Store) gateWorkspaceFileCountTx(ctx context.Context, tx pgx.Tx, workspaceID string, requested int, batch bool) error {
	if requested < 0 {
		return fmt.Errorf("negative file request: %d", requested)
	}
	tier, err := s.lockWorkspaceOwnerPlanTx(ctx, tx, workspaceID)
	if err != nil {
		return err
	}
	limits, err := s.PlanLimits(tier)
	if err != nil {
		return err
	}
	files, reserved, err := s.workspaceFileUsageTx(ctx, tx, workspaceID)
	if err != nil {
		return err
	}
	if batch && requested > limits.FilesPerUpload {
		return &FileLimitExceededError{
			WorkspaceID: workspaceID,
			Used:        files,
			Reserved:    reserved,
			Requested:   requested,
			Limit:       limits.FilesPerUpload,
			Kind:        "batch",
		}
	}
	if files+reserved+requested > limits.FilesPerWorkspace {
		return &FileLimitExceededError{
			WorkspaceID: workspaceID,
			Used:        files,
			Reserved:    reserved,
			Requested:   requested,
			Limit:       limits.FilesPerWorkspace,
			Kind:        "workspace",
		}
	}
	return nil
}

// AssertWorkspaceFileRoom is the non-insert preflight for a batch (cloud
// import). It locks the workspace, checks room, and rolls back — the inserts
// still go through gateWorkspaceFilesTx.
func (s *Store) AssertWorkspaceFileRoom(ctx context.Context, workspaceID string, requested int) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	return s.gateWorkspaceFilesTx(ctx, tx, workspaceID, requested)
}

// AssertSourceUploadRoom runs a source upload's reservation gates (the
// uploader's editor access and storage, the workspace's file cap, a new topic's
// place) and rolls back, so an upload's create refuses what its reservation
// would before it waits for the upload class. The reservation still gates.
func (s *Store) AssertSourceUploadRoom(ctx context.Context, workspaceID, userID, topicName string, size int64) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	if _, err := s.lockFileEditorMutationTx(ctx, tx, workspaceID, userID, userID); err != nil {
		return err
	}
	if err := s.assertUploadTopicFitsTx(ctx, tx, workspaceID, topicName); err != nil {
		return err
	}
	if err := s.gateStorageTx(ctx, tx, userID, size); err != nil {
		return err
	}
	// Standalone files take no count cap for now (Epo 2026-10-27).
	if workspaceID == "" {
		return nil
	}
	return s.gateWorkspaceFilesTx(ctx, tx, workspaceID, 1)
}

func (s *Store) releaseStorageReservationTx(ctx context.Context, tx pgx.Tx, userID string, bytes int64) error {
	if bytes < 0 {
		return fmt.Errorf("negative storage reservation release: %d", bytes)
	}
	if err := s.ensureStorageRowTx(ctx, tx, userID); err != nil {
		return err
	}
	if err := s.lockStorageRowTx(ctx, tx, userID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE user_storage
		SET reserved_bytes=GREATEST(0, reserved_bytes-$2), updated_at=now()
		WHERE user_id=$1`, userID, bytes)
	return err
}

func (s *Store) StorageUsage(ctx context.Context, userID string) (StorageUsage, error) {
	return s.unlockedStorageUsage(ctx, s.pool, userID)
}

// ReconcileStorage recomputes counters from authoritative rows. Each user is
// repaired in its own short transaction, and only ledger rows observed before
// the authoritative read are removed; a concurrent material update therefore
// remains for the next pass instead of being lost.
func (s *Store) ReconcileStorage(
	ctx context.Context,
	run ReconcileRun,
) (scanned int64, repaired int64, errorCount int64, err error) {
	rows, err := s.pool.Query(ctx, `SELECT id FROM users ORDER BY id`)
	if err != nil {
		return 0, 0, 0, err
	}
	defer rows.Close()
	for rows.Next() {
		var userID string
		if err := rows.Scan(&userID); err != nil {
			return scanned, repaired, errorCount, err
		}
		scanned++
		tx, err := s.pool.Begin(ctx)
		if err != nil {
			return scanned, repaired, errorCount, err
		}
		changed, err := s.reconcileStorageUserTx(ctx, tx, run, userID)
		if err != nil {
			_ = tx.Rollback(ctx)
			if errors.Is(err, ErrReconciliationLeaseLost) {
				return scanned, repaired, errorCount, err
			}
			errorCount++
			if reportErr := s.InsertReconciliationReport(
				ctx,
				run,
				"storage_user_error",
				"user",
				userID,
				userID,
				map[string]any{"outcome": "error", "stage": "reconcile_user"},
			); reportErr != nil {
				return scanned, repaired, errorCount, reportErr
			}
			continue
		}
		if err := tx.Commit(ctx); err != nil {
			errorCount++
			if reportErr := s.InsertReconciliationReport(
				ctx,
				run,
				"storage_user_error",
				"user",
				userID,
				userID,
				map[string]any{"outcome": "error", "stage": "commit_user"},
			); reportErr != nil {
				return scanned, repaired, errorCount, reportErr
			}
			continue
		}
		if changed {
			repaired++
		}
	}
	return scanned, repaired, errorCount, rows.Err()
}

// storageRecountSQL is reconciliation's count of a user's ($1) used and
// reserved bytes from the authoritative rows.
// A paper's or hand-in's file and an assignment's drawing are charged to the
// billed_to its submission took once the assignment was billed (Epo
// 2026-12-01, migration 0202), else to no one, and a file staff deleted to no
// one either (migration 0203); their uploads reserve nothing.
// An assignment drawing's kept picture is charged to no one (Epo 2026-12-02,
// migration 0207).
// A file's, editor image's or material's thumbnail counts beside its bytes
// (Epo 2026-12-08, migration 0212).
const storageRecountSQL = `SELECT
	COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM files WHERE user_id=$1 AND submission_position IS NULL), 0)
	+ COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM files WHERE billed_to=$1 AND trashed_at IS NULL), 0)
	+ COALESCE((SELECT sum(storage_bytes) FROM source_documents WHERE user_id=$1),0)
	+ COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM editor_assets
		WHERE user_id=$1 AND status='ready'), 0)
	+ COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM materials
		WHERE owner_user_id=$1), 0)
	+ COALESCE((SELECT sum(frozen_bytes) FROM assignments
		WHERE frozen_by=$1), 0)
	+ COALESCE((SELECT sum(board_bytes + image_bytes + picture_bytes) FROM drawings
		WHERE user_id=$1 AND NOT assignment), 0)
	+ COALESCE((SELECT sum(board_bytes + picture_bytes) FROM drawings
		WHERE billed_to=$1), 0),
	COALESCE((SELECT sum(COALESCE(reserved_size, declared_size)) FROM upload_sessions
		WHERE user_id=$1 AND status='pending' AND expires_at > now()), 0)`

func (s *Store) reconcileStorageUserTx(
	ctx context.Context,
	tx pgx.Tx,
	run ReconcileRun,
	userID string,
) (bool, error) {
	if err := assertReconciliationLeaseTx(ctx, tx, run); err != nil {
		return false, err
	}
	if err := s.lockStorageRowTx(ctx, tx, userID); err != nil {
		return false, err
	}
	var oldUsed, oldReserved int64
	if err := tx.QueryRow(ctx, `
		SELECT used_bytes, reserved_bytes
		  FROM user_storage WHERE user_id = $1`, userID).
		Scan(&oldUsed, &oldReserved); err != nil {
		return false, err
	}
	for _, query := range []string{
		`SELECT id FROM files WHERE user_id=$1 FOR UPDATE`,
		`SELECT id FROM editor_assets WHERE user_id=$1 FOR UPDATE`,
		`SELECT id FROM materials WHERE owner_user_id=$1 FOR UPDATE`,
		`SELECT id FROM assignments WHERE frozen_by=$1 FOR UPDATE`,
		`SELECT id FROM drawings WHERE user_id=$1 FOR UPDATE`,
		`SELECT id FROM files WHERE billed_to=$1 FOR UPDATE`,
		`SELECT id FROM drawings WHERE billed_to=$1 FOR UPDATE`,
		`SELECT id FROM upload_sessions
			WHERE user_id=$1 AND status='pending' AND expires_at > now() FOR UPDATE`,
	} {
		rows, err := tx.Query(ctx, query, userID)
		if err != nil {
			return false, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return false, err
			}
		}
		queryErr := rows.Err()
		rows.Close()
		if queryErr != nil {
			return false, queryErr
		}
	}
	var maxDeltaID int64
	if err := tx.QueryRow(ctx, `SELECT COALESCE(max(id), 0)
		FROM user_storage_deltas WHERE user_id=$1`, userID).Scan(&maxDeltaID); err != nil {
		return false, err
	}
	var used, reserved int64
	if err := tx.QueryRow(ctx, storageRecountSQL, userID).Scan(&used, &reserved); err != nil {
		return false, err
	}
	changed := oldUsed != used || oldReserved != reserved
	if changed {
		if _, err := tx.Exec(ctx, `UPDATE user_storage
			SET used_bytes=$2, reserved_bytes=$3, updated_at=now()
			WHERE user_id=$1`, userID, used, reserved); err != nil {
			return false, err
		}
		if err := insertReconciliationReportTx(
			ctx,
			tx,
			run,
			"storage_counter_drift",
			"user",
			userID,
			userID,
			map[string]any{
				"outcome":               "repaired",
				"previousUsedBytes":     oldUsed,
				"previousReservedBytes": oldReserved,
				"repairedUsedBytes":     used,
				"repairedReservedBytes": reserved,
			},
		); err != nil {
			return false, err
		}
	}
	_, err := tx.Exec(ctx, `DELETE FROM user_storage_deltas
		WHERE user_id=$1 AND id <= $2`, userID, maxDeltaID)
	return changed, err
}

// StorageBreakdown is what a payer's storage holds, by kind, recounted from the
// rows the meter counts (Epo 2026-11-13): files (uploads and their saved
// documents, notes, quizzes, sets and assignment copies, a note's PDF and file
// attachments, billed submission files), images (the images and audio in
// notes, quizzes and sets) and canvas (drawn answers' boards and images,
// canvases with their boards and images). The three add up to the recount's
// used bytes.
type StorageBreakdown struct {
	FilesBytes  int64 `json:"filesBytes"`
	ImagesBytes int64 `json:"imagesBytes"`
	CanvasBytes int64 `json:"canvasBytes"`
}

func (s *Store) storageBreakdown(ctx context.Context, userID string) (StorageBreakdown, error) {
	var b StorageBreakdown
	err := s.pool.QueryRow(ctx, `WITH assets AS (
		SELECT a.purpose, a.size_bytes + a.thumbnail_bytes AS size_bytes, m.kind = 'canvas' AS on_canvas
		  FROM editor_assets a LEFT JOIN materials m ON m.id = a.material_id
		 WHERE a.user_id=$1 AND a.status='ready'
	) SELECT
		COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM files WHERE user_id=$1 AND submission_position IS NULL), 0)
		+ COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM files WHERE billed_to=$1 AND trashed_at IS NULL), 0)
		+ COALESCE((SELECT sum(storage_bytes) FROM source_documents WHERE user_id=$1), 0)
		+ COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM materials WHERE owner_user_id=$1 AND kind <> 'canvas'), 0)
		+ COALESCE((SELECT sum(frozen_bytes) FROM assignments WHERE frozen_by=$1), 0)
		+ COALESCE((SELECT sum(size_bytes) FROM assets
			WHERE purpose IN ('pdf','file') AND on_canvas IS NOT TRUE), 0),
		COALESCE((SELECT sum(size_bytes) FROM assets
			WHERE purpose IN ('image','audio','cover') AND on_canvas IS NOT TRUE), 0),
		COALESCE((SELECT sum(board_bytes + image_bytes + picture_bytes) FROM drawings WHERE user_id=$1 AND NOT assignment), 0)
		+ COALESCE((SELECT sum(board_bytes + picture_bytes) FROM drawings WHERE billed_to=$1), 0)
		+ COALESCE((SELECT sum(size_bytes + thumbnail_bytes) FROM materials WHERE owner_user_id=$1 AND kind = 'canvas'), 0)
		+ COALESCE((SELECT sum(size_bytes) FROM assets
			WHERE purpose = 'board' OR on_canvas), 0)`, userID).
		Scan(&b.FilesBytes, &b.ImagesBytes, &b.CanvasBytes)
	return b, err
}
