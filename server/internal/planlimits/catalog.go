package planlimits

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

const (
	TierFree = "free"
	TierPro  = "pro"
	// TierInternal is the developers' own plan, granted only by SQL
	// (users.plan_override, Epo 2026-12-28). Its row is optional: an environment
	// has it once deploy/internal-plan.sql ran there. It is not held to Pro's
	// limits, so a raised Pro limit never stops a start.
	TierInternal = "internal"
)

var ErrCatalogNotLoaded = errors.New("plan limits catalog not loaded")

// Limits is the complete set of user-facing numeric limits for one plan.
// OwnedWorkspaces caps the workspaces a user owns and has joined together
// (named for its older owned-only meaning); zero is unlimited.
type Limits struct {
	StorageBytes      int64
	CreditMicros      int64
	SourceFileBytes   int64
	OwnedWorkspaces   int
	FilesPerWorkspace int
	FilesPerUpload    int
	// ImageBytes caps one uploaded image (2 MiB on every plan, Epo
	// 2026-10-24); the browser compresses every image to fit.
	ImageBytes int64
	// TextFileBytes caps one text file (sourceupload.IsTextFile), 2 MiB on
	// every plan (Epo 2026-11-05, Q629, Q630): 30 MiB of text is too much to
	// send to a model.
	TextFileBytes int64
	// TopicsPerWorkspace caps a workspace's topics by its owner's plan (10
	// on Free, 20 on Pro, Epo 2026-11-03).
	TopicsPerWorkspace int
	// ItemBanks caps the question banks an account owns, its default
	// included, and BankQuestions the questions in one bank by its owner's
	// plan (5 and 100 on Free, 50 and 2,000 on Pro, Epo 2026-12-03).
	// BankQuestions stays within fieldlimits.BankQuestionIDs, the most one
	// request names.
	ItemBanks     int
	BankQuestions int
}

// EditorAssetBytes caps one editor asset of the purpose: artwork takes up to
// 1 MiB of the image cap, audio the per-file cap uploads take (Epo
// 2026-10-15).
func (l Limits) EditorAssetBytes(purpose string) int64 {
	switch purpose {
	case "cover":
		return min(l.ImageBytes, 1<<20)
	case "image":
		return l.ImageBytes
	case "board":
		// A canvas's or a drawn sample answer's board, charged its gzipped
		// size: at most a drawing's own cap, which its JSON is held to.
		return fieldlimits.DrawingBoardBytes
	}
	return l.SourceFileBytes
}

// FileBytes caps one source file by its name: a text file the text cap, any
// other the per-file cap.
func (l Limits) FileBytes(name string) int64 {
	if sourceupload.IsTextFile(name) {
		return l.TextFileBytes
	}
	return l.SourceFileBytes
}

// Catalog is an immutable startup snapshot. Its map is private so request
// paths can read values but cannot replace them or observe database edits.
type Catalog struct {
	byTier map[string]Limits
}

func Load(ctx context.Context, pool *pgxpool.Pool) (Catalog, error) {
	rows, err := pool.Query(ctx, `SELECT plan_tier, storage_limit_bytes,
		credit_limit_micros, source_file_max_bytes,
		owned_workspace_limit, files_per_workspace, files_per_upload,
		image_max_bytes, text_file_max_bytes, topics_per_workspace,
		item_banks_per_user, questions_per_item_bank
		FROM plan_limits ORDER BY plan_tier`)
	if err != nil {
		return Catalog{}, fmt.Errorf("load plan limits: %w", err)
	}
	defer rows.Close()

	byTier := make(map[string]Limits, 3)
	for rows.Next() {
		var (
			tier            string
			limits          Limits
			ownedWorkspaces *int
		)
		if err := rows.Scan(
			&tier,
			&limits.StorageBytes,
			&limits.CreditMicros,
			&limits.SourceFileBytes,
			&ownedWorkspaces,
			&limits.FilesPerWorkspace,
			&limits.FilesPerUpload,
			&limits.ImageBytes,
			&limits.TextFileBytes,
			&limits.TopicsPerWorkspace,
			&limits.ItemBanks,
			&limits.BankQuestions,
		); err != nil {
			return Catalog{}, fmt.Errorf("scan plan limits: %w", err)
		}
		if tier != TierFree && tier != TierPro && tier != TierInternal {
			return Catalog{}, fmt.Errorf("unknown plan tier %q", tier)
		}
		if _, exists := byTier[tier]; exists {
			return Catalog{}, fmt.Errorf("duplicate plan tier %q", tier)
		}
		if ownedWorkspaces != nil {
			limits.OwnedWorkspaces = *ownedWorkspaces
		}
		if err := validate(tier, limits); err != nil {
			return Catalog{}, err
		}
		byTier[tier] = limits
	}
	if err := rows.Err(); err != nil {
		return Catalog{}, fmt.Errorf("load plan limits: %w", err)
	}
	free, hasFree := byTier[TierFree]
	pro, hasPro := byTier[TierPro]
	if !hasFree || !hasPro {
		return Catalog{}, errors.New("plan limits must contain free and pro")
	}
	if err := validateUpgrade(free, pro); err != nil {
		return Catalog{}, err
	}
	return Catalog{byTier: byTier}, nil
}

func validate(tier string, limits Limits) error {
	if limits.StorageBytes <= 0 || limits.CreditMicros <= 0 ||
		limits.SourceFileBytes <= 0 ||
		limits.OwnedWorkspaces < 0 || limits.FilesPerWorkspace <= 0 ||
		limits.FilesPerUpload <= 0 || limits.ImageBytes <= 0 ||
		limits.TextFileBytes <= 0 || limits.TopicsPerWorkspace <= 0 ||
		limits.ItemBanks <= 0 || limits.BankQuestions <= 0 {
		return fmt.Errorf("plan %q contains a non-positive limit", tier)
	}
	if limits.BankQuestions > fieldlimits.BankQuestionIDs {
		return fmt.Errorf("plan %q questions per bank exceeds the %d a request may name", tier, fieldlimits.BankQuestionIDs)
	}
	if limits.FilesPerUpload > limits.FilesPerWorkspace {
		return fmt.Errorf("plan %q files per upload exceeds files per workspace", tier)
	}
	return nil
}

func validateUpgrade(free, pro Limits) error {
	if pro.StorageBytes < free.StorageBytes ||
		pro.CreditMicros < free.CreditMicros ||
		pro.SourceFileBytes < free.SourceFileBytes ||
		pro.FilesPerWorkspace < free.FilesPerWorkspace ||
		pro.FilesPerUpload < free.FilesPerUpload ||
		pro.ImageBytes < free.ImageBytes ||
		pro.TextFileBytes < free.TextFileBytes ||
		pro.TopicsPerWorkspace < free.TopicsPerWorkspace ||
		pro.ItemBanks < free.ItemBanks ||
		pro.BankQuestions < free.BankQuestions {
		return errors.New("pro plan limits cannot be lower than free plan limits")
	}
	if free.OwnedWorkspaces == 0 && pro.OwnedWorkspaces != 0 {
		return errors.New("pro owned-workspace limit cannot be finite when free is unlimited")
	}
	if free.OwnedWorkspaces > 0 && pro.OwnedWorkspaces > 0 &&
		pro.OwnedWorkspaces < free.OwnedWorkspaces {
		return errors.New("pro owned-workspace limit cannot be lower than free")
	}
	return nil
}

func (c Catalog) For(tier string) (Limits, error) {
	if c.byTier == nil {
		return Limits{}, ErrCatalogNotLoaded
	}
	limits, ok := c.byTier[tier]
	if !ok {
		return Limits{}, fmt.Errorf("unknown plan tier %q", tier)
	}
	return limits, nil
}

// largest is the most any loaded plan allows of one limit.
func (c Catalog) largest(limit func(Limits) int64) (int64, error) {
	if c.byTier == nil {
		return 0, ErrCatalogNotLoaded
	}
	var most int64
	for _, limits := range c.byTier {
		most = max(most, limit(limits))
	}
	return most, nil
}

func (c Catalog) MaxSourceFileBytes() (int64, error) {
	return c.largest(func(l Limits) int64 { return l.SourceFileBytes })
}

// SourceExportCap is what a source room's edits keep its file under: the text
// cap in a text room, in an Office room the largest plan's per-file cap. KEEP
// IN SYNC WITH export_cap in collaboration-rs/crates/sources/src/store.rs.
func (c Catalog) SourceExportCap(format string) (int64, error) {
	if format != "text" {
		return c.MaxSourceFileBytes()
	}
	return c.largest(func(l Limits) int64 { return l.TextFileBytes })
}
