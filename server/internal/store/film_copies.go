package store

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

// The films a copy links (Epo 2026-12-23, "One rule everywhere"; 2026-12-24,
// "The same film, linked"): a clone, a quiz made or filled from a bank and a
// paste each keep the link to a film whoever copies manages. Any other becomes
// the same stored film already where the copy goes, else a copy of it there, a
// file charged to whoever copies, else is left out, naming one over their
// per-file cap. planFilms decides and copyFilmsTx makes the copies. A bank
// question's films are rows of its own, never linked (adoptBankFilmsTx).

// linkedFilm is a film an item links, for who may read it.
type linkedFilm struct {
	id, bankQuestionID, workspaceID, payer string
	hidden                                 bool
}

// filmReadable is whether actorID may take film f into a copy: a bank
// question's by its bank; any other when they uploaded it, read its file by
// the workspace (one hidden from members its editors' alone), or play it in an
// item (playsFilm). It is the read rule, never the clone rule, as a pasted
// picture's is (Epo 2026-12-22, FC-M1, "Same as pictures"). roles keeps each
// workspace's answer.
func (s *Store) filmReadable(ctx context.Context, q queryer, actorID string, f linkedFilm, roles map[string]WorkspaceRole) (bool, error) {
	if f.bankQuestionID != "" {
		_, err := s.bankFilmRole(ctx, q, actorID, f.id)
		if errors.Is(err, ErrNotFound) {
			return false, nil
		}
		return err == nil, err
	}
	if f.payer == actorID {
		return true, nil
	}
	if f.workspaceID != "" {
		role, seen := roles[f.workspaceID]
		if !seen {
			var err error
			if _, role, err = workspaceRoles(ctx, q, actorID, f.workspaceID); err != nil && !errors.Is(err, ErrNotFound) {
				return false, err
			}
			roles[f.workspaceID] = role
		}
		if role != "" && (!f.hidden || RoleCanEdit(role)) {
			return true, nil
		}
	}
	return s.playsFilm(ctx, q, actorID, f.id)
}

// filmTarget is where a copy's films go: files of workspaceID, or for "" the
// ones ownerID keeps outside workspaces.
type filmTarget struct {
	workspaceID, ownerID string
	// trashed: a film there keeps its link while in the trash, for a restore
	// to bring it back (a paste).
	trashed bool
}

// place is the target over a files row f, with $2 as at.
func (t filmTarget) place() (where, at string) {
	if t.workspaceID == "" {
		return `f.workspace_id IS NULL AND f.user_id=$2 AND f.bank_question_id IS NULL`, t.ownerID
	}
	return `f.workspace_id=$2`, t.workspaceID
}

func (t filmTarget) holds(f linkedFilm) bool {
	return f.bankQuestionID == "" && f.workspaceID == t.workspaceID && (t.workspaceID != "" || f.payer == t.ownerID)
}

// filmPlan is what each film a copied content links becomes: itself (there, or
// the copier's to link), the same film already there, or its copy; a film left
// out has no link.
type filmPlan struct {
	links map[string]string
	// copies are the films to copy, each to the row links names.
	copies []string
	// over are the films left out for the copier's per-file cap, and in a
	// paste the pictures and clips over theirs.
	over map[string]DroppedAsset
}

// lost is film or picture id as what question questionID ("" for none) loses.
func (p filmPlan) lost(questionID, id string) DroppedAsset {
	d := p.over[id]
	d.QuestionID, d.AssetID = questionID, id
	return d
}

// planFilms decides what the films ids become at target for a copier
// (target.ownerID) under limits. reads is whether they may copy a film from
// elsewhere that they do not manage. Films on one stored object become one
// file, one there already hidden from members too, who play it through the item
// that links it.
func (s *Store) planFilms(ctx context.Context, q rowsQueryer, limits planlimits.Limits, target filmTarget, ids []string, reads func(linkedFilm) (bool, error)) (filmPlan, error) {
	plan := filmPlan{links: map[string]string{}, over: map[string]DroppedAsset{}}
	if len(ids) == 0 {
		return plan, nil
	}
	place, at := target.place()
	rows, err := q.Query(ctx, `SELECT b.id, COALESCE(b.bank_question_id,''), COALESCE(b.workspace_id,''), b.user_id,
			b.hidden, b.name, b.size_bytes, COALESCE(b.blob_path,''),
			b.trashed_at IS NOT NULL, b.status='ready' AND COALESCE(b.blob_path,'') <> '',
			(SELECT `+managesFilmSQL("$3")+` FROM files f WHERE f.id=b.id AND `+ownFilmSQL+`) IS TRUE,
			COALESCE((SELECT f.id FROM files f WHERE f.blob_path=b.blob_path AND `+place+` AND `+liveFilmSQL+`
				ORDER BY f.hidden, f.added_at, f.id LIMIT 1), '')
		FROM files b
		WHERE b.id=ANY($1) AND b.kind='film' AND b.submission_position IS NULL ORDER BY b.added_at, b.id`,
		ids, at, target.ownerID)
	if err != nil {
		return plan, err
	}
	type film struct {
		linkedFilm
		name, blob, there       string
		size                    int64
		trashed, ready, manages bool
	}
	films, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (film, error) {
		var f film
		return f, row.Scan(&f.id, &f.bankQuestionID, &f.workspaceID, &f.payer, &f.hidden, &f.name, &f.size, &f.blob,
			&f.trashed, &f.ready, &f.manages, &f.there)
	})
	if err != nil {
		return plan, err
	}
	copied := map[string]string{}
	for _, f := range films {
		if target.holds(f.linkedFilm) && (!f.trashed || target.trashed) {
			plan.links[f.id] = f.id
			continue
		}
		if f.trashed || !f.ready {
			continue
		}
		if f.manages {
			plan.links[f.id] = f.id
			continue
		}
		if may, err := reads(f.linkedFilm); err != nil {
			return plan, err
		} else if !may {
			continue
		}
		link := f.there
		if link == "" {
			link = copied[f.blob]
		}
		if fileCap := limits.FileBytes(f.name); link == "" && f.size > fileCap {
			plan.over[f.id] = DroppedAsset{LimitBytes: fileCap, Name: f.name}
			continue
		}
		if link == "" {
			link = uid("f")
			copied[f.blob] = link
			plan.copies = append(plan.copies, f.id)
		}
		plan.links[f.id] = link
	}
	return plan, nil
}

// takesFilm is filmReadable for the films of a note, set or quiz: a bank
// question's film only its bank gives.
func (s *Store) takesFilm(ctx context.Context, q queryer, actorID string) func(linkedFilm) (bool, error) {
	roles := map[string]WorkspaceRole{}
	return func(f linkedFilm) (bool, error) {
		if f.bankQuestionID != "" {
			return false, nil
		}
		return s.filmReadable(ctx, q, actorID, f, roles)
	}
}

// contentFilms are the distinct films contents link, in order.
func contentFilms(contents ...string) ([]string, error) {
	var ids []string
	for _, content := range contents {
		linked, err := materialdoc.FilmFileIDs(content)
		if err != nil {
			return nil, err
		}
		for _, id := range linked {
			if !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	return ids, nil
}

// contentLeftOut is what a copy left out of content before, now after: a
// quiz's questions left out whole, each by its number in the quiz with what it
// lost, then what was over the copier's cap in what stayed. A film or picture
// gone from what stayed goes unsaid: the source shows it is.
func contentLeftOut(before, after string, plan filmPlan, assets map[string]string) ([]DroppedAsset, error) {
	var out []DroppedAsset
	asked, err := contentQuestions(before)
	if err != nil {
		return nil, err
	}
	kept, err := contentQuestions(after)
	if err != nil {
		return nil, err
	}
	for i, q := range asked {
		id, _ := q["id"].(string)
		if slices.ContainsFunc(kept, func(k map[string]any) bool { return k["id"] == id }) {
			continue
		}
		var lost []DroppedAsset
		for _, asset := range questions.AssetIDs(q) {
			if assets[asset] == "" {
				lost = append(lost, plan.lost(id, asset))
			}
		}
		for _, film := range questionFilmIDs(q) {
			if plan.links[film] == "" {
				lost = append(lost, plan.lost(id, film))
			}
		}
		out = append(out, questionLeftOut(id, i+1, lost)...)
	}
	if len(plan.over) == 0 {
		return out, nil
	}
	linked, err := contentFilms(before)
	if err != nil {
		return nil, err
	}
	pictures, err := materialdoc.EditorAssetIDs(before)
	if err != nil {
		return nil, err
	}
	for _, id := range append(linked, pictures...) {
		_, large := plan.over[id]
		if large && !slices.ContainsFunc(out, func(d DroppedAsset) bool { return d.AssetID == id }) {
			out = append(out, plan.lost("", id))
		}
	}
	return out, nil
}

// contentQuestions are the questions of a material's content, none for a note or
// set.
func contentQuestions(content string) ([]map[string]any, error) {
	raw, _, err := materialdoc.ExtractQuiz(content)
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	return out, json.Unmarshal(raw, &out)
}

// filmCopies is what copyFilmsTx copies and where to.
type filmCopies struct {
	// actorID pays. workspaceID is "" for none.
	actorID, workspaceID string
	topicID              *string
	// hidden from the workspace's members or not; nil keeps each film's flag.
	hidden *bool
	// sources are the films, each to the new row links names.
	sources []string
	links   map[string]string
	// pending is what the transaction still charges actorID after the films.
	pending int64
	// ungated leaves storage to the caller: a bank move, gated on what it adds
	// once its source is gone.
	ungated bool
}

// copyFilmsTx copies films as c says, charged after the workspace's file count
// and the storage gate. The caller holds the sources (FOR SHARE, or a clone's
// snapshot) and, for a workspace, its locks. A source gone since refuses the
// copy.
func (s *Store) copyFilmsTx(ctx context.Context, tx pgx.Tx, c filmCopies) ([]ThumbnailCopy, error) {
	if len(c.sources) == 0 {
		return nil, nil
	}
	films, err := snapshotCloneFilesTx(ctx, tx, `f.id=ANY($1) ORDER BY f.added_at, f.id`, c.sources)
	if err != nil {
		return nil, err
	}
	if len(films) != len(c.sources) {
		return nil, ErrBankQuestionAssets
	}
	limits, err := s.planLimitsTx(ctx, tx, c.actorID)
	if err != nil {
		return nil, err
	}
	var bytes int64
	for _, f := range films {
		if fileCap := limits.FileBytes(f.name); f.sizeBytes > fileCap {
			return nil, &FileTooLargeError{LimitBytes: fileCap, Text: sourceupload.IsTextFile(f.name), Name: f.name}
		}
		bytes += f.sizeBytes + f.sourceBytes + int64(f.thumbnailBytes)
	}
	if err := lockCloneBlobPathsTx(ctx, tx, cloneFileBlobPaths(films)); err != nil {
		return nil, err
	}
	if c.workspaceID != "" {
		if err := s.gateWorkspaceFileTotalTx(ctx, tx, c.workspaceID, len(films)); err != nil {
			return nil, err
		}
	}
	if !c.ungated {
		if err := s.gateStorageTx(ctx, tx, c.actorID, bytes+c.pending); err != nil {
			return nil, err
		}
	}
	var thumbnails []ThumbnailCopy
	for _, f := range films {
		if c.hidden != nil {
			f.hidden = *c.hidden
		}
		thumbnail, err := insertCloneFileTx(ctx, tx, f, c.links[f.id], c.workspaceID, c.actorID, c.topicID, f.name, time.Now().UnixMicro())
		if err != nil {
			return nil, err
		}
		if thumbnail != nil {
			thumbnails = append(thumbnails, *thumbnail)
		}
	}
	return thumbnails, nil
}

// copyFittingFilmsTx is copyFilmsTx for a copy that goes on without its films:
// when they fit neither the payer's storage nor the workspace's file count, or
// one of them, it copies none, drops their links and answers why in refused.
func (s *Store) copyFittingFilmsTx(ctx context.Context, tx pgx.Tx, c filmCopies) (thumbnails []ThumbnailCopy, refused, err error) {
	copies, err := tx.Begin(ctx)
	if err != nil {
		return nil, nil, err
	}
	thumbnails, err = s.copyFilmsTx(ctx, copies, c)
	if overQuota(err) {
		made := map[string]bool{}
		for _, source := range c.sources {
			made[c.links[source]] = true
		}
		maps.DeleteFunc(c.links, func(_, link string) bool { return made[link] })
		return nil, err, copies.Rollback(ctx)
	}
	if err != nil {
		return nil, nil, err
	}
	return thumbnails, nil, copies.Commit(ctx)
}

// PasteOutcome is what a paste's copies left behind besides their ids.
type PasteOutcome struct {
	// Refused is why a copy did not fit its payer's storage or the workspace's
	// file count, and was left out.
	Refused error
	// Dropped is what was left out otherwise, for the writer to be told.
	Dropped []DroppedAsset
	// Files is how many film files the paste added, and Thumbnails theirs, to
	// copy once it committed.
	Files      int
	Thumbnails []ThumbnailCopy
}

// overQuota is whether err refuses a copy for want of room.
func overQuota(err error) bool {
	var storage *QuotaExceededError
	var files *FileLimitExceededError
	return errors.As(err, &storage) || errors.As(err, &files)
}

// AdoptFilms answers the film blocks an update brought into note materialID,
// inserted or pasted, with the films it may show, and links them for the actor:
// one the actor manages keeps its id wherever it is (Epo 2026-12-24, "The same
// film, linked"), as one in the note's own place does, in the trash too;
// another they can play becomes the same film already there or a copy, a file
// in the note's topic, hidden as the note is and charged to the actor; and
// anything else is left out and answered in Dropped. One the note, as last
// saved, already shows keeps its id, so moving or duplicating its block copies
// and drops nothing (Epo 2026-12-23, OC-M1), and so does one it was linked to
// before, brought back by an undo or a cut and paste, whoever does it. The caller checked edit access;
// limits are the actor's.
func (s *Store) AdoptFilms(ctx context.Context, actorID, workspaceID, materialID string, ids []string, limits planlimits.Limits) (map[string]string, PasteOutcome, error) {
	var out PasteOutcome
	var plan filmPlan
	err := s.inTx(ctx, func(tx pgx.Tx) error {
		if _, err := s.lockEditorAssetScopeTx(ctx, tx, workspaceID, materialID, actorID); err != nil {
			return err
		}
		var topicID *string
		var hidden bool
		var saved string
		if err := tx.QueryRow(ctx, `SELECT m.topic_id, `+materialHiddenSQL+`, m.content FROM materials m WHERE m.id=$1`, materialID).
			Scan(&topicID, &hidden, &saved); err != nil {
			return err
		}
		shown, err := contentFilms(saved)
		if err != nil {
			return err
		}
		linked, err := openFilmsTx(ctx, tx, materialID)
		if err != nil {
			return err
		}
		own := append(shown, linked...)
		pasted := slices.DeleteFunc(slices.Clone(ids), func(id string) bool { return slices.Contains(own, id) })
		// Held as AdoptEditorAssets holds its sources.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM files WHERE id=ANY($1) ORDER BY id FOR SHARE`, pasted); err != nil {
			return err
		}
		if plan, err = s.planFilms(ctx, tx, limits, filmTarget{workspaceID: workspaceID, ownerID: actorID, trashed: true}, pasted,
			s.takesFilm(ctx, tx, actorID)); err != nil {
			return err
		}
		for _, id := range pasted {
			if plan.links[id] == "" {
				out.Dropped = append(out.Dropped, plan.lost("", id))
			}
		}
		if out.Thumbnails, out.Refused, err = s.copyFittingFilmsTx(ctx, tx, filmCopies{
			actorID: actorID, workspaceID: workspaceID, topicID: topicID, hidden: &hidden,
			sources: plan.copies, links: plan.links,
		}); err != nil {
			return err
		}
		if out.Refused == nil {
			out.Files = len(plan.copies)
		}
		for _, id := range ids {
			if slices.Contains(own, id) {
				plan.links[id] = id
			}
		}
		return linkFilmsTx(ctx, tx, materialID, actorID, slices.Collect(maps.Values(plan.links)))
	})
	if err != nil {
		return nil, PasteOutcome{}, err
	}
	return plan.links, out, nil
}
