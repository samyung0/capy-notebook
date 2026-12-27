package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"path"
	"slices"
	"sort"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

/* -------------------------------------------------------------- access checks

Sharing model: workspace privacy is inherited by everything inside it, while
standalone materials keep their own privacy.
  - owner / member → read (and write per role)
  - public         → signed-in nonmembers receive share_role
  - link           → a signed-in nonmember receives share_role only after
                     presenting the signed link once (RedeemShareToken), as
                     Google's "anyone with the link" plus resource key (Sam
                     2026-10-18); making it private clears those grants
  - private        → owner/members only (404 for everyone else)
A caller's effective role is the more permissive of their membership and the
share role. Roles are grants rather than caps: capping a member at their
invited role would not restrain anyone, since the same link hands that access
to every other signed-in account. Content authority (documents, comments,
topics, files, materials, generation, clone) follows the effective role;
workspace settings follow persisted membership only. */

// workspaceRoles reads the actor's persisted membership and the role the
// workspace effectively grants them. The owner is owner in both. userID "" is
// tolerated and yields no role. A deleted or deletion-pending owner's workspace
// is not found for anyone, a suspended owner's for anyone but the owner (who
// keeps the locked-account answer of the session checks).
func workspaceRoles(ctx context.Context, q rowQueryer, userID, wsID string) (member, effective WorkspaceRole, err error) {
	var owner string
	var privacy Privacy
	var shareRole ShareRole
	var linkGranted bool
	err = q.QueryRow(ctx, `SELECT w.user_id, w.privacy, w.share_role, COALESCE(wm.role,''),
			EXISTS(SELECT 1 FROM workspace_link_grants g WHERE g.workspace_id=w.id AND g.user_id=$2)
		FROM workspaces w
		JOIN users owner ON owner.id=w.user_id
		LEFT JOIN workspace_members wm ON wm.workspace_id=w.id AND wm.user_id=$2
		WHERE w.id=$1 AND owner.deleted_at IS NULL
			AND owner.deletion_requested_at IS NULL
			AND (owner.suspended_at IS NULL OR owner.id=$2)`, wsID, userID).Scan(&owner, &privacy, &shareRole, &member, &linkGranted)
	if isNoRows(err) {
		return "", "", ErrNotFound
	}
	if err != nil {
		return "", "", err
	}
	if userID == "" {
		return "", "", nil
	}
	if owner == userID {
		member = RoleOwner
	}
	// A link workspace reaches a nonmember only through a redeemed link.
	if member == "" && privacy == PrivacyLink && !linkGranted {
		return "", "", nil
	}
	return member, EffectiveRole(member, privacy, shareRole), nil
}

// linkReachSQL is true when the signed-in user may take a shared workspace's
// share role: public, a member, or holding a redeemed link (workspaceRoles).
// ws names the workspaces row alias, user the parameter.
func linkReachSQL(ws, user string) string {
	return `(` + ws + `.privacy='public'
		OR EXISTS(SELECT 1 FROM workspace_members lm WHERE lm.workspace_id=` + ws + `.id AND lm.user_id=` + user + `)
		OR EXISTS(SELECT 1 FROM workspace_link_grants lg WHERE lg.workspace_id=` + ws + `.id AND lg.user_id=` + user + `))`
}

// EffectiveRole is a member's grant raised by what the workspace hands to
// every signed-in nonmember.
func EffectiveRole(member WorkspaceRole, privacy Privacy, shareRole ShareRole) WorkspaceRole {
	return MaxRole(member, nonmemberGrant(privacy, shareRole))
}

// WorkspaceRoles exposes both grants in one query for callers that need
// membership and effective role together.
func (s *Store) WorkspaceRoles(ctx context.Context, userID, wsID string) (member, effective WorkspaceRole, err error) {
	return workspaceRoles(ctx, s.pool, userID, wsID)
}

// WorkspaceAccess reports whether userID may read wsID. isOwner is true for
// the owner; (false, nil) means member or shared read access.
func (s *Store) WorkspaceAccess(ctx context.Context, userID, wsID string) (isOwner bool, err error) {
	if userID == "" {
		return false, ErrNotFound
	}
	member, effective, err := workspaceRoles(ctx, s.pool, userID, wsID)
	if err != nil {
		return false, err
	}
	if effective == "" {
		return false, ErrNotFound
	}
	return member == RoleOwner, nil
}

// WorkspaceRole returns only the persisted membership role ("" for a
// nonmember). Workspace settings and the member roster use it.
func (s *Store) WorkspaceRole(ctx context.Context, userID, wsID string) (WorkspaceRole, error) {
	member, _, err := workspaceRoles(ctx, s.pool, userID, wsID)
	return member, err
}

// WorkspaceEffectiveRole is the membership raised by the share role wherever
// the workspace is link/public. ErrNotFound when the caller has no access.
func (s *Store) WorkspaceEffectiveRole(ctx context.Context, userID, wsID string) (WorkspaceRole, error) {
	if userID == "" {
		return "", ErrNotFound
	}
	_, effective, err := workspaceRoles(ctx, s.pool, userID, wsID)
	if err != nil {
		return "", err
	}
	if effective == "" {
		return "", ErrNotFound
	}
	return effective, nil
}

// AssertWorkspaceEditor gates workspace content: topics, files, materials,
// generation. Member editors and link/public share-role editors both pass.
func (s *Store) AssertWorkspaceEditor(ctx context.Context, userID, wsID string) error {
	role, err := s.WorkspaceEffectiveRole(ctx, userID, wsID)
	if err != nil {
		return err
	}
	if !RoleCanEdit(role) {
		return ErrForbidden
	}
	return nil
}

// AssertWorkspaceMemberEditor gates workspace settings (name, tags,
// sharing, stats), which stay with persisted owner/editor membership.
func (s *Store) AssertWorkspaceMemberEditor(ctx context.Context, userID, wsID string) error {
	role, err := s.WorkspaceRole(ctx, userID, wsID)
	if err != nil {
		return err
	}
	if !RoleCanEdit(role) {
		return ErrForbidden
	}
	return nil
}

func RoleCanEdit(role WorkspaceRole) bool {
	return role == RoleOwner || role == RoleEditor
}

func roleRank(role WorkspaceRole) int {
	switch role {
	case RoleOwner:
		return 3
	case RoleEditor:
		return 2
	case RoleViewer:
		return 1
	default:
		return 0
	}
}

// nonmemberGrant is the role a link/public workspace hands to every signed-in
// nonmember; a private workspace grants nothing.
func nonmemberGrant(privacy Privacy, shareRole ShareRole) WorkspaceRole {
	if privacy == PrivacyLink || privacy == PrivacyPublic {
		return shareRole.WorkspaceRole()
	}
	return ""
}

// MaxRole returns the more permissive of two grants.
func MaxRole(a, b WorkspaceRole) WorkspaceRole {
	if roleRank(b) > roleRank(a) {
		return b
	}
	return a
}

func CapabilitiesForRole(role WorkspaceRole, canView bool) AccessCapabilities {
	return AccessCapabilities{
		CanView:          canView || role != "",
		CanEdit:          RoleCanEdit(role),
		CanEditContent:   RoleCanEdit(role),
		CanManageMembers: role == RoleOwner,
	}
}

// materialEffectiveAccess derives the caller's role on a material:
//   - standalone material's owner or workspace owner: owner
//   - workspace member: their role, raised to the share role where the
//     workspace is link/public
//   - signed-in nonmember of a link/public workspace: the share role
//   - standalone link/public material: viewer
//   - a canvas: materialAccessRow.canvasRole
//
// The owner's lifecycle hides it as workspaceRoles does. A workspace material
// hidden from members is not found for a viewer (Epo 2026-11-03) but one reading
// it in an assignment (assignedSQL), nor is a graded quiz's own quiz; an
// embedded one follows its note.
func materialEffectiveAccess(
	ctx context.Context,
	q rowQueryer,
	userID, matID string,
) (WorkspaceRole, error) {
	return materialAccess(ctx, q, userID, matID, false)
}

// materialHiddenFromSQL is whether material m is hidden from user $2, should
// they not edit its workspace: materialHiddenSQL, but for one attached to an
// assignment of theirs (the collaboration server's LIVE_ROLE_SQL is the same).
var materialHiddenFromSQL = `(` + materialHiddenSQL + ` AND NOT ` + assignedSQL("af.material_id=m.id", "$2") + `)`

// materialAccess is materialEffectiveAccess over a live material, or with
// trashed over a trashed one: the role the caller would have were it not
// trashed (DeletedMaterial).
func materialAccess(
	ctx context.Context,
	q rowQueryer,
	userID, matID string,
	trashed bool,
) (WorkspaceRole, error) {
	if userID == "" {
		return "", ErrNotFound
	}
	var materialOwner, wsID, workspaceOwner, parentID *string
	var materialPrivacy Privacy
	var workspacePrivacy *Privacy
	var shareRole *ShareRole
	var memberRole WorkspaceRole
	var linkGranted, hidden bool
	var canvas canvasAccess
	err := q.QueryRow(ctx, `
		SELECT m.owner_user_id, m.privacy, m.workspace_id, w.user_id, w.privacy, w.share_role,
			COALESCE(wm.role, ''), m.parent_material_id,
			`+materialHiddenFromSQL+`,
			EXISTS(SELECT 1 FROM workspace_link_grants g WHERE g.workspace_id=w.id AND g.user_id=$2)
				OR EXISTS(SELECT 1 FROM material_link_grants g WHERE g.material_id=m.id AND g.user_id=$2),
			`+canvasAccessCols+`
		FROM materials m
		LEFT JOIN workspaces w ON w.id=m.workspace_id
		JOIN users owner ON owner.id=COALESCE(w.user_id, m.owner_user_id)
		LEFT JOIN workspace_members wm
			ON wm.workspace_id=w.id AND wm.user_id=$2`+canvasAccessJoins+`
		WHERE m.id=$1 AND (m.trashed_at IS NOT NULL)=$3 AND owner.deleted_at IS NULL
			AND owner.deletion_requested_at IS NULL
			AND (owner.suspended_at IS NULL OR owner.id=$2)`, matID, userID, trashed).Scan(
		&materialOwner,
		&materialPrivacy,
		&wsID,
		&workspaceOwner,
		&workspacePrivacy,
		&shareRole,
		&memberRole,
		&parentID,
		&hidden,
		&linkGranted,
		&canvas.is, &canvas.shared, &canvas.inWorkspace, &canvas.workspaceRole,
	)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	// An embedded material is reachable exactly as its note is (trashed with
	// it). Its block removed from a live note, it is trashed alone and was
	// reachable as that note still is.
	if parentID != nil {
		role, err := materialAccess(ctx, q, userID, *parentID, trashed)
		if trashed && errors.Is(err, ErrNotFound) {
			return materialAccess(ctx, q, userID, *parentID, false)
		}
		return role, err
	}
	row := materialAccessRow{
		materialOwner: materialOwner, materialPrivacy: materialPrivacy,
		workspaceID: wsID, workspaceOwner: workspaceOwner, workspacePrivacy: workspacePrivacy,
		shareRole: shareRole, memberRole: memberRole, hidden: hidden, linkGranted: linkGranted,
		canvas: canvas,
	}
	role := row.role(userID)
	if role == "" {
		return "", ErrNotFound
	}
	return role, nil
}

// materialAccessRow is what a material's access depends on, read for its
// caller; an embedded material's are its note's.
type materialAccessRow struct {
	materialOwner, workspaceID, workspaceOwner *string
	materialPrivacy                            Privacy
	workspacePrivacy                           *Privacy
	shareRole                                  *ShareRole
	memberRole                                 WorkspaceRole
	hidden, linkGranted                        bool
	canvas                                     canvasAccess
}

// canvasAccess is what a canvas's access depends on beyond its creator
// (materialOwner): a canvas sits in no workspace, so the one it was drawn in
// (canvas_workspace_id) is read apart from workspaceID.
type canvasAccess struct {
	is, shared, inWorkspace bool
	// workspaceRole is the caller's role in that workspace: owner, their
	// membership's, or none, also when the workspace owner's account is not
	// live (as liveWorkspaceSQL).
	workspaceRole WorkspaceRole
}

// canvasAccessCols and canvasAccessJoins read canvasAccess for the materials
// row m and the caller $2.
const (
	canvasAccessCols = `m.kind='canvas', m.canvas_shared, m.canvas_workspace_id IS NOT NULL,
			CASE WHEN cwo.id IS NULL THEN '' WHEN cwo.id=$2 THEN 'owner' ELSE COALESCE(cwm.role, '') END`
	canvasAccessJoins = `
		LEFT JOIN workspaces cw ON cw.id=m.canvas_workspace_id
		LEFT JOIN users cwo ON cwo.id=cw.user_id AND cwo.deleted_at IS NULL
			AND cwo.deletion_requested_at IS NULL AND cwo.suspended_at IS NULL
		LEFT JOIN workspace_members cwm ON cwm.workspace_id=cw.id AND cwm.user_id=$2`
)

// canvasRole is the caller's role on a canvas (Epo 2026-11-18; the
// collaboration server's access::canvas_role is the same rule). One in no
// workspace is its creator's alone. One drawn in a workspace follows the
// caller's role there, so a leaver and a link or public visitor hold nothing
// (Epo 2026-11-09): its creator owns it, and once it is shared the other
// members hold it by their workspace role. No link, grant or hidden flag
// applies to a canvas.
func (r materialAccessRow) canvasRole(userID string) WorkspaceRole {
	creator := r.materialOwner != nil && *r.materialOwner == userID
	switch {
	case !r.canvas.inWorkspace:
		if creator {
			return RoleOwner
		}
		return ""
	case r.canvas.workspaceRole == "":
		return ""
	case creator:
		return RoleOwner
	case r.canvas.shared:
		return r.canvas.workspaceRole
	}
	return ""
}

// role is the caller's effective role, "" when the material is out of reach.
func (r materialAccessRow) role(userID string) WorkspaceRole {
	if r.canvas.is {
		return r.canvasRole(userID)
	}
	// A workspace material's owner_user_id is its payer (uploader pays) and
	// grants nothing: access follows the workspace.
	if r.workspaceID == nil && r.materialOwner != nil && *r.materialOwner == userID {
		return RoleOwner
	}
	if r.workspaceOwner != nil && *r.workspaceOwner == userID {
		return RoleOwner
	}

	// A link resource reaches a nonmember only through a redeemed link.
	workspaceShared := r.workspaceID != nil && r.workspacePrivacy != nil &&
		(*r.workspacePrivacy == PrivacyPublic ||
			(*r.workspacePrivacy == PrivacyLink && (r.memberRole != "" || r.linkGranted)))
	materialShared := r.workspaceID == nil &&
		(r.materialPrivacy == PrivacyPublic || (r.materialPrivacy == PrivacyLink && r.linkGranted))
	var sharedRole WorkspaceRole
	switch {
	case workspaceShared && r.shareRole != nil:
		sharedRole = r.shareRole.WorkspaceRole()
	case workspaceShared, materialShared:
		sharedRole = RoleViewer
	}
	role := MaxRole(r.memberRole, sharedRole)
	if role == "" || (r.hidden && !RoleCanEdit(role)) {
		return ""
	}
	return role
}

// ReadableMaterialIDs lists which of ids the caller can read, by the same rule
// as MaterialEffectiveRole, in one query: the sweep of a device's kept copies
// asks at every page load, and a token per copy would cost seven reads each
// (Epo 2026-11-04). In no order.
func (s *Store) ReadableMaterialIDs(ctx context.Context, userID string, ids []string) ([]string, error) {
	roles, err := materialRoles(ctx, s.pool, userID, ids)
	return slices.AppendSeq([]string{}, maps.Keys(roles)), err
}

// materialRoles is the caller's role on each of ids they can read.
func materialRoles(ctx context.Context, q queryer, userID string, ids []string) (map[string]WorkspaceRole, error) {
	if userID == "" || len(ids) == 0 {
		return nil, nil
	}
	rows, err := q.Query(ctx, `
		SELECT wanted.id, m.owner_user_id, m.privacy, m.workspace_id, w.user_id, w.privacy, w.share_role,
			COALESCE(wm.role, ''), `+materialHiddenFromSQL+`,
			EXISTS(SELECT 1 FROM workspace_link_grants g WHERE g.workspace_id=w.id AND g.user_id=$2)
				OR EXISTS(SELECT 1 FROM material_link_grants g WHERE g.material_id=m.id AND g.user_id=$2),
			`+canvasAccessCols+`
		FROM materials wanted
		JOIN materials m ON m.id=COALESCE(wanted.parent_material_id, wanted.id)
		LEFT JOIN workspaces w ON w.id=m.workspace_id
		JOIN users owner ON owner.id=COALESCE(w.user_id, m.owner_user_id)
		LEFT JOIN workspace_members wm
			ON wm.workspace_id=w.id AND wm.user_id=$2`+canvasAccessJoins+`
		WHERE wanted.id = ANY($1::text[]) AND wanted.trashed_at IS NULL AND m.trashed_at IS NULL
			AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL
			AND (owner.suspended_at IS NULL OR owner.id=$2)`, ids, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	roles := map[string]WorkspaceRole{}
	for rows.Next() {
		var id string
		var row materialAccessRow
		if err := rows.Scan(
			&id, &row.materialOwner, &row.materialPrivacy, &row.workspaceID, &row.workspaceOwner,
			&row.workspacePrivacy, &row.shareRole, &row.memberRole, &row.hidden, &row.linkGranted,
			&row.canvas.is, &row.canvas.shared, &row.canvas.inWorkspace, &row.canvas.workspaceRole,
		); err != nil {
			return nil, err
		}
		if role := row.role(userID); role != "" {
			roles[id] = role
		}
	}
	return roles, rows.Err()
}

// UpdateStandaloneMaterialPrivacy is the only material-sharing write. It
// rejects workspace materials and resource-kind mismatches before delegating
// to the ordinary lifecycle-fenced material update.
func (s *Store) UpdateStandaloneMaterialPrivacy(
	ctx context.Context,
	userID, materialID, expectedKind string,
	privacy Privacy,
) (Material, error) {
	material, err := s.GetMaterial(ctx, materialID)
	if err != nil {
		return Material{}, err
	}
	if material.OwnerUserID != userID || material.WorkspaceID != "" || material.ParentMaterialID != "" ||
		(expectedKind != "" && string(material.Kind) != expectedKind) {
		return Material{}, ErrNotFound
	}
	// A canvas takes no link or public sharing (Epo 2026-11-09); one drawn in
	// a workspace is shared with it through SetCanvasShared.
	if material.Kind == MaterialCanvas {
		return Material{}, ErrForbidden
	}
	return s.UpdateMaterial(ctx, materialID, MaterialPatch{
		Privacy: &privacy, UpdatedBy: userID,
	})
}

func (s *Store) MaterialEffectiveRole(ctx context.Context, userID, matID string) (WorkspaceRole, error) {
	return materialEffectiveAccess(ctx, s.pool, userID, matID)
}

// MaterialAccess reports whether userID may read the material.
func (s *Store) MaterialAccess(ctx context.Context, userID, matID string) (isOwner bool, err error) {
	role, err := s.MaterialEffectiveRole(ctx, userID, matID)
	if err != nil {
		return false, err
	}
	return role == RoleOwner, nil
}

// AssertMaterialEditor gates document, comment and metadata writes. A
// standalone material is editable by its owner only.
func (s *Store) AssertMaterialEditor(ctx context.Context, userID, matID string) error {
	role, err := s.MaterialEffectiveRole(ctx, userID, matID)
	if err != nil {
		return err
	}
	if !RoleCanEdit(role) {
		return ErrForbidden
	}
	return nil
}

// FileWorkspaceID resolves the owning workspace of a file (for access checks);
// "" for a standalone file, whose access is FileEffectiveRole's.
func (s *Store) FileWorkspaceID(ctx context.Context, fileID string) (string, error) {
	wsID, _, err := s.fileWorkspace(ctx, fileID, false)
	return wsID, err
}

// fileWorkspace is a file's workspace ("" when standalone) and whether it is
// hidden from members; a trashed file's with trashed. A bank question's film
// has neither: only FileReadRole knows it (bankFilmRole).
func (s *Store) fileWorkspace(ctx context.Context, fileID string, trashed bool) (wsID string, hidden bool, err error) {
	err = s.pool.QueryRow(ctx, `SELECT COALESCE(workspace_id, ''), hidden FROM files WHERE id=$1 AND (trashed_at IS NOT NULL)=$2
		AND (NOT $2 OR submission_position IS NULL) AND bank_question_id IS NULL`, fileID, trashed).Scan(&wsID, &hidden)
	if isNoRows(err) {
		return "", false, ErrNotFound
	}
	return wsID, hidden, err
}

// FileEffectiveRole is the caller's role on a file: its workspace role, or
// for a standalone file owner to its payer alone (never shared, Epo
// 2026-10-27), hidden by the owner's lifecycle as a standalone material is.
// A file hidden from members is not found for a viewer (Epo 2026-11-03).
func (s *Store) FileEffectiveRole(ctx context.Context, userID, fileID string) (WorkspaceRole, error) {
	return s.fileAccess(ctx, userID, fileID, false)
}

// DeletedItem names a trashed item for a caller who could read it were it
// not trashed (Epo 2026-11-20, Q41): their unsent edits to it are offered,
// while edits to an item whose access went are dropped. Name is a material's
// title or a file's name; Kind its material or file kind.
type DeletedItem struct {
	Name string
	Kind string
}

// DeletedMaterial is the trashed material matID for a caller who could read
// it were it not trashed (materialAccess, so hidden, standalone and canvas
// rules all hold); anyone else, a live material and a purged one are
// ErrNotFound.
func (s *Store) DeletedMaterial(ctx context.Context, userID, matID string) (DeletedItem, error) {
	if _, err := materialAccess(ctx, s.pool, userID, matID, true); err != nil {
		return DeletedItem{}, err
	}
	// Still trashed as its name is read: one restored since is not deleted.
	var item DeletedItem
	err := s.pool.QueryRow(ctx, `SELECT title, kind FROM materials WHERE id=$1 AND trashed_at IS NOT NULL`, matID).Scan(&item.Name, &item.Kind)
	if isNoRows(err) {
		return DeletedItem{}, ErrNotFound
	}
	return item, err
}

// DeletedFile is DeletedMaterial for a file (fileAccess).
func (s *Store) DeletedFile(ctx context.Context, userID, fileID string) (DeletedItem, error) {
	if _, err := s.fileAccess(ctx, userID, fileID, true); err != nil {
		return DeletedItem{}, err
	}
	var item DeletedItem
	err := s.pool.QueryRow(ctx, `SELECT name, kind FROM files WHERE id=$1 AND trashed_at IS NOT NULL`, fileID).Scan(&item.Name, &item.Kind)
	if isNoRows(err) {
		return DeletedItem{}, ErrNotFound
	}
	return item, err
}

// fileAccess is FileEffectiveRole over a live file, or with trashed over a
// trashed one.
func (s *Store) fileAccess(ctx context.Context, userID, fileID string, trashed bool) (WorkspaceRole, error) {
	if userID == "" {
		return "", ErrNotFound
	}
	wsID, hidden, err := s.fileWorkspace(ctx, fileID, trashed)
	if err != nil {
		return "", err
	}
	if wsID != "" {
		role, err := s.WorkspaceEffectiveRole(ctx, userID, wsID)
		if err == nil && hidden && !RoleCanEdit(role) {
			return "", ErrNotFound
		}
		return role, err
	}
	var owned bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS (
		SELECT 1 FROM files f JOIN users owner ON owner.id=f.user_id
		WHERE f.id=$1 AND f.workspace_id IS NULL AND (f.trashed_at IS NOT NULL)=$3 AND f.user_id=$2
			AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL)`,
		fileID, userID, trashed).Scan(&owned); err != nil {
		return "", err
	}
	if !owned {
		return "", ErrNotFound
	}
	return RoleOwner, nil
}

// assignedSQL: user reads what assignment_files row af attaches, a file or a
// material, through its posted assignment, hidden from members or moved to
// another workspace since (Epo 2026-12-24): the class's staff and the members
// it is given to. A graded quiz's question paper waits for a member's Start
// (Epo 2026-11-20), so it stays unread until the clock runs.
func assignedSQL(attached, user string) string {
	return `EXISTS (SELECT 1 FROM assignment_files af
		JOIN assignments a ON a.id=af.assignment_id AND NOT a.draft
		JOIN workspaces aw ON aw.id=a.workspace_id AND ` + liveWorkspaceSQL("aw.id") + `
		LEFT JOIN workspace_members wm ON wm.workspace_id=aw.id AND wm.user_id=` + user + `
		WHERE ` + attached + ` AND (aw.user_id=` + user + ` OR wm.role IN ('owner', 'editor') OR CASE WHEN a.paper_file
			THEN EXISTS (SELECT 1 FROM attempts t WHERE t.assignment_id=a.id AND t.user_id=wm.user_id)
			ELSE ` + givenSQL + ` END))`
}

var readsAssignedSQL = `SELECT EXISTS (SELECT 1 FROM files f
	WHERE f.id=$1 AND f.trashed_at IS NULL AND ` + fileOwnerLiveSQL + ` AND ` + assignedSQL("af.file_id=f.id", "$2") + `)`

func readsAssigned(ctx context.Context, q rowQueryer, fileID, userID string) (bool, error) {
	var ok bool
	err := q.QueryRow(ctx, readsAssignedSQL, fileID, userID).Scan(&ok)
	return ok, err
}

// FileReadRole is FileEffectiveRole for the routes a reader opens a file
// through (its row, its links, its view session): a file also opens, as a
// viewer, for one reading it in an assignment (assignedSQL), and a bank
// question's film for the bank's readers (bankFilmRole). Chat, the agent's
// tools and listings keep the hidden rule, and a film an item shows plays in
// the item alone (MaterialFilm).
func (s *Store) FileReadRole(ctx context.Context, userID, fileID string) (WorkspaceRole, error) {
	role, err := s.FileEffectiveRole(ctx, userID, fileID)
	if !errors.Is(err, ErrNotFound) || userID == "" {
		return role, err
	}
	if role, err := s.bankFilmRole(ctx, s.pool, userID, fileID); !errors.Is(err, ErrNotFound) {
		return role, err
	}
	assigned, err := readsAssigned(ctx, s.pool, fileID, userID)
	if err != nil {
		return "", err
	}
	if !assigned {
		return "", ErrNotFound
	}
	return RoleViewer, nil
}

// TopicWorkspaceID resolves the owning workspace of a topic.
func (s *Store) TopicWorkspaceID(ctx context.Context, topicID string) (string, error) {
	var wsID string
	err := s.pool.QueryRow(ctx, `SELECT workspace_id FROM topics WHERE id=$1`, topicID).Scan(&wsID)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return wsID, err
}

// GetWorkspaceShared reads a workspace without asserting ownership (the caller
// must have verified access via WorkspaceAccess).
func (s *Store) GetWorkspaceShared(ctx context.Context, id string) (Workspace, error) {
	w, err := s.scanWorkspace(s.pool.QueryRow(ctx, "SELECT "+wsCols+wsFrom+"WHERE w.id=$1", id))
	if isNoRows(err) {
		return w, ErrNotFound
	}
	return w, err
}

// CanCloneFrom is who may copy what sits in a workspace, on roles already read
// (assertCloneSourceTx): members of any role and effective editors; of a class,
// effective editors alone (Epo 2026-11-04), so never a viewer member.
func CanCloneFrom(kind WorkspaceKind, member, effective WorkspaceRole) bool {
	if kind == WorkspaceClass {
		return RoleCanEdit(effective)
	}
	return member != "" || RoleCanEdit(effective)
}

/* -------------------------------------------------------------------- cloning */

// rewriteCardIDs re-keys every card in a flashcards document.
// flashcard_cards.card_id is a global primary key, so a cloned set mints fresh
// card ids before its lookup rows are inserted.
func rewriteCardIDs(_ string, content string) (newContent string, newIDs []string, err error) {
	return rewriteCardIDsWithMap(content, map[string]string{})
}

func rewriteCardIDsWithMap(content string, idMap map[string]string) (newContent string, newIDs []string, err error) {
	return materialdoc.RewriteFlashcardIDs(content, idMap, func() string { return uid("c") })
}

// snapshotStandaloneCloneAssets is what an item's copy takes along: the
// pictures and clips contents show, each to its new id, and their bytes. over
// names those left out for the copier's per-file limits.
func snapshotStandaloneCloneAssets(
	ctx context.Context,
	tx pgx.Tx,
	source Material,
	embeddedIDs []string,
	contents []string,
	limits planlimits.Limits,
) (assets []workspaceCloneAsset, assetMap map[string]string, bytes int64, over map[string]DroppedAsset, err error) {
	// contents[0] is the source's, the rest follow embeddedIDs. Each copied
	// asset belongs to the clone of the material whose content uses it, so a
	// note's save never deletes its embedded quiz's images.
	materialIDs := []string{source.ID}
	materialIDs = append(materialIDs, embeddedIDs...)
	referencedBy := map[string]string{}
	for i, content := range contents {
		ids, err := materialdoc.EditorAssetIDs(content)
		if err != nil {
			return nil, nil, 0, nil, err
		}
		for _, id := range ids {
			if _, seen := referencedBy[id]; !seen {
				referencedBy[id] = materialIDs[i]
			}
		}
	}
	ids := make([]string, 0, len(referencedBy))
	for id := range referencedBy {
		ids = append(ids, id)
	}
	assetMap, over = make(map[string]string, len(ids)), map[string]DroppedAsset{}
	if len(ids) == 0 {
		return nil, assetMap, 0, over, nil
	}
	// A standalone note's assets may hang off its embedded rows, so every
	// material whose content was scanned is an acceptable home.
	rows, err := tx.Query(ctx, `SELECT id, name, purpose, object_path, content_type,
		size_bytes, thumbnail_bytes, status, COALESCE(etag,''), created_at, completed_at
		FROM editor_assets
		WHERE id=ANY($1) AND status='ready' AND trashed_at IS NULL AND purpose<>'cover' AND (
			($2 <> '' AND workspace_id=$2) OR
			($2 = '' AND material_id=ANY($3))
		)`, ids, source.WorkspaceID, materialIDs)
	if err != nil {
		return nil, nil, 0, nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var asset workspaceCloneAsset
		if err := rows.Scan(
			&asset.oldID, &asset.name, &asset.purpose, &asset.objectPath,
			&asset.contentType, &asset.sizeBytes, &asset.thumbnailBytes, &asset.status, &asset.etag,
			&asset.createdAt, &asset.completedAt,
		); err != nil {
			return nil, nil, 0, nil, err
		}
		if limit := limits.EditorAssetBytes(asset.purpose); asset.sizeBytes > limit {
			over[asset.oldID] = DroppedAsset{LimitBytes: limit, Name: asset.name}
			continue
		}
		asset.newID = copiedAssetID(asset.oldID)
		asset.materialID = referencedBy[asset.oldID]
		assetMap[asset.oldID] = asset.newID
		bytes += asset.sizeBytes + asset.thumbnailBytes
		assets = append(assets, asset)
	}
	if err := rows.Err(); err != nil {
		return nil, nil, 0, nil, err
	}
	return assets, assetMap, bytes, over, nil
}

type workspaceCloneTopic struct {
	id          string
	name        string
	description string
	position    int
}

type workspaceCloneFile struct {
	filmDisplay                 *FilmDisplay
	id, name, kind, status      string
	topicID, parser, blobPath   *string
	sourceETag                  *string
	contentHash, sourceSHA256   *string
	sizeBytes                   int64
	position                    int64
	indexed, everParsed, hidden bool
	parseMode                   string
	indexLimit                  *string
	provenance                  []byte
	thumbnailKey                *string
	thumbnailBytes              int32
	preview                     []byte
	revision                    int64
	// scopeFileNames is its made-from line, which a copy keeps as a material
	// copy does (Epo 2026-10-21).
	scopeFileNames []string
	// The saved edit state (source_documents), when the file has one: its
	// base blob is locked like the published one and its bytes are charged.
	sourceBasePath *string
	sourceBytes    int64
	// copiedFrom is its lineage (migration 0227), which its copy extends.
	copiedFrom []string
}

// snapshotCloneFilesTx reads the files a clone copies, filtered by where
// ($1): ready files, and partial ones (failed with a served index, a part
// missing), which copy as partial so the copy's owner can retry them (parts
// design Q2). indexed counts only an index that is ready.
func snapshotCloneFilesTx(ctx context.Context, tx pgx.Tx, where string, args ...any) ([]workspaceCloneFile, error) {
	rows, err := tx.Query(ctx,
		`SELECT f.id, f.topic_id, f.position, f.name, f.kind, f.size_bytes, f.status,
			i.served, f.parser, f.blob_path, f.source_etag,
			f.content_hash, f.source_sha256, f.parse_mode, f.ever_parsed_successfully,
			f.index_limit, f.provenance, f.thumbnail_key, f.thumbnail_bytes, f.preview, f.revision, f.scope_file_names,
			d.base_blob_path, COALESCE(d.storage_bytes, 0), f.hidden, f.film_display, f.copied_from
		 FROM files f LEFT JOIN source_documents d ON d.file_id=f.id
		 CROSS JOIN LATERAL (SELECT f.indexed AND EXISTS (
				SELECT 1 FROM rag_file_contents fc
				JOIN rag_contents rc ON rc.id=fc.content_id
				WHERE fc.file_id=f.id AND rc.status='ready'
			) AS served) i
		 WHERE (f.status='ready' OR (f.status='failed' AND i.served)) AND f.trashed_at IS NULL AND `+where,
		args...,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var files []workspaceCloneFile
	for rows.Next() {
		var file workspaceCloneFile
		if err := rows.Scan(
			&file.id, &file.topicID, &file.position, &file.name, &file.kind,
			&file.sizeBytes, &file.status, &file.indexed, &file.parser,
			&file.blobPath, &file.sourceETag, &file.contentHash, &file.sourceSHA256,
			&file.parseMode, &file.everParsed, &file.indexLimit, &file.provenance,
			&file.thumbnailKey, &file.thumbnailBytes, &file.preview, &file.revision, &file.scopeFileNames,
			&file.sourceBasePath, &file.sourceBytes, &file.hidden, &file.filmDisplay, &file.copiedFrom,
		); err != nil {
			return nil, err
		}
		files = append(files, file)
	}
	return files, rows.Err()
}

// copiedFromMax is how many ancestors a file's lineage keeps, stored nearest
// last (Epo 2026-12-22, "Cap lineage at 32"): a chain of clones stays bounded.
const copiedFromMax = 32

// insertCloneFileTx copies one snapshot file into workspaceID as newID: its
// published bytes, made-from names, published captions and saved edit state, which reopens at
// epoch 1 on the same base (job, refresh and notice columns start empty; the
// reprocess mark travels, so a copy of bytes an export-only publication left
// unindexed is indexed like its source). It keeps the source's hidden flag (Epo
// 2026-11-04), which means nothing without a workspace, and records the source
// as its nearest ancestor, last in copied_from (Epo 2026-12-22), keeping the
// nearest copiedFromMax. Its thumbnail is copied under the new id once the
// transaction commits.
func insertCloneFileTx(
	ctx context.Context,
	tx pgx.Tx,
	f workspaceCloneFile,
	newID, workspaceID, actorID string,
	topicID *string,
	name string,
	position int64,
) (*ThumbnailCopy, error) {
	lineage := f.copiedFrom
	if len(lineage) >= copiedFromMax {
		lineage = lineage[len(lineage)-copiedFromMax+1:]
	}
	// The cloner pays and is credited (uploader pays).
	if _, err := tx.Exec(ctx, `INSERT INTO files
		(id, workspace_id, user_id, created_by, topic_id, position, name, kind, size_bytes, added_at, status, indexed, parser, blob_path,
		 source_etag, content_hash, source_sha256, parse_mode, ever_parsed_successfully, index_limit, provenance, preview, revision,
		 scope_file_names, hidden, film_display, copied_from)
		VALUES ($1,NULLIF($2,''),$3,$3,$4,$5,$6,$7,$8,now(),$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)`,
		newID, workspaceID, actorID, topicID, position, name, f.kind, f.sizeBytes, f.status, f.indexed, f.parser, f.blobPath,
		f.sourceETag, f.contentHash, f.sourceSHA256, f.parseMode, f.everParsed, f.indexLimit, f.provenance, f.preview, f.revision,
		f.scopeFileNames, f.hidden && workspaceID != "", f.filmDisplay, append(slices.Clip(lineage), f.id)); err != nil {
		return nil, err
	}
	// Saved edits travel (Epo 2026-10-11): the base state, the rows saved over
	// it in the source's current epoch (migration 0075) renumbered to epoch 1,
	// and the log totals they make up, which storage_bytes charges. One
	// statement reads them all, so a save in between cannot split them.
	// base_revision equals the copied files.revision, as CheckSourceAccess
	// requires.
	if f.sourceBasePath != nil {
		if _, err := tx.Exec(ctx, `WITH src AS (
				SELECT * FROM source_documents WHERE file_id=$1
			), doc AS (
				INSERT INTO source_documents
				(user_id, file_id, format, epoch, checkpoint, indexed_checkpoint, base_revision, base_blob_path,
				 base_source_sha256, state, pending_effects, net_tokens, last_edited_at, last_refresh_requested_at,
				 seed_bytes, state_seed_sha256, rebuild_pending, published_state, published_state_seed_sha256, rebuild_refusal,
				 reprocess_at, log_bytes, log_rows)
				SELECT $3, $2, format, 1, checkpoint, indexed_checkpoint, $4, base_blob_path,
				 base_source_sha256, state, pending_effects, net_tokens, last_edited_at, last_refresh_requested_at,
				 seed_bytes, state_seed_sha256, rebuild_pending, published_state, published_state_seed_sha256, rebuild_refusal,
				 reprocess_at, log_bytes, log_rows
				FROM src
			)
			INSERT INTO source_document_updates (file_id, epoch, checkpoint, update)
			SELECT $2, 1, u.checkpoint, u.update
			FROM source_document_updates u JOIN src ON u.file_id = src.file_id AND u.epoch = src.epoch`,
			f.id, newID, actorID, f.revision); err != nil {
			return nil, err
		}
	}
	if err := cloneImageCaptionAssociations(ctx, tx, f.id, newID); err != nil {
		return nil, err
	}
	// A key's path names a file of the row's own workspace, so the clone gets
	// a copy under its own file id.
	if f.thumbnailKey == nil {
		return nil, nil
	}
	return &ThumbnailCopy{
		FileID: newID, From: *f.thumbnailKey, Bytes: f.thumbnailBytes,
		To: "thumbs/" + newID + "/" + path.Base(*f.thumbnailKey),
	}, nil
}

type workspaceCloneAsset struct {
	oldID, newID                           string
	materialID                             string // the source material that uses it
	name, purpose, objectPath, contentType string
	status                                 string
	sizeBytes                              int64
	// thumbnailBytes: its card, copied with it and charged beside its bytes
	// (migration 0212), so the storage gate counts it too.
	thumbnailBytes int64
	etag           string
	createdAt      time.Time
	completedAt    *time.Time
}

type workspaceCloneMaterial struct {
	material  Material
	newID     string
	content   string
	metrics   materialdoc.DocumentMetrics
	preview   json.RawMessage
	sizeBytes int64
	cardIDs   []string
}

// sameIndexText reports whether a note's copy indexes to the source's text,
// so the copy can take the source's index instead of being indexed again.
// Each side's items are its embedded rows' contents by id: their text is
// part of the note's.
func sameIndexText(before string, beforeItems map[string]string, after string, afterItems map[string]string) (bool, error) {
	a, err := materialdoc.ExtractIndexText(before, beforeItems)
	if err != nil {
		return false, err
	}
	b, err := materialdoc.ExtractIndexText(after, afterItems)
	return a == b, err
}

// cloneMentions applies the mention rule (Epo 2026-10-11): a mention of a
// user outside the copy's destination becomes plain "@Name" text.
func cloneMentions(content string, members map[string]bool) (string, error) {
	return materialdoc.PlainMentions(content, func(userID string) bool { return members[userID] })
}

type workspaceCloneSnapshot struct {
	topics      []workspaceCloneTopic
	files       []workspaceCloneFile
	assets      []workspaceCloneAsset
	materials   []workspaceCloneMaterial
	materialIDs map[string]string
	bytes       int64
	// Files left out: materials whose stored content the current rules
	// refuse, and files past the cloner's per-file cap.
	skipped int
}

func lockCloneBlobPathsTx(
	ctx context.Context,
	tx pgx.Tx,
	paths []string,
) error {
	unique := make(map[string]struct{}, len(paths))
	for _, path := range paths {
		if path != "" {
			unique[path] = struct{}{}
		}
	}
	if len(unique) == 0 {
		return nil
	}
	ordered := make([]string, 0, len(unique))
	for path := range unique {
		ordered = append(ordered, path)
	}
	sort.Strings(ordered)
	rows, err := tx.Query(ctx, `SELECT object_path FROM blobs
		WHERE object_path=ANY($1::text[])
		ORDER BY object_path FOR UPDATE`, ordered)
	if err != nil {
		return err
	}
	defer rows.Close()
	locked := 0
	for rows.Next() {
		locked++
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if locked != len(ordered) {
		return ErrCloneSourceChanged
	}
	return nil
}

// cloneFileBlobPaths lists the paths copies of files will reference.
// Thumbnail keys are not among them: a clone copies those objects after it
// commits.
func cloneFileBlobPaths(files []workspaceCloneFile) []string {
	paths := make([]string, 0, len(files))
	for _, file := range files {
		if file.blobPath != nil {
			paths = append(paths, *file.blobPath)
		}
		if file.sourceBasePath != nil {
			paths = append(paths, *file.sourceBasePath)
		}
	}
	return paths
}

func workspaceCloneBlobPaths(snapshot workspaceCloneSnapshot) []string {
	paths := cloneFileBlobPaths(snapshot.files)
	for _, asset := range snapshot.assets {
		paths = append(paths, asset.objectPath)
	}
	return paths
}

// snapshotWorkspaceForClone reads and rewrites everything a workspace clone
// copies, leaving out pictures and clips over limits. The new workspace has
// only actorID, so other mentions turn plain.
func (s *Store) snapshotWorkspaceForClone(
	ctx context.Context,
	tx pgx.Tx,
	workspaceID, actorID string,
	limits planlimits.Limits,
) (workspaceCloneSnapshot, error) {
	var snapshot workspaceCloneSnapshot
	// A viewer's clone leaves out what is hidden from members (Epo
	// 2026-11-03); an owner's or editor's takes everything, each item keeping
	// its flag (Epo 2026-11-04). A graded quiz's own quiz never goes.
	_, role, err := workspaceRoles(ctx, tx, actorID, workspaceID)
	if err != nil {
		return workspaceCloneSnapshot{}, err
	}
	seeHidden := RoleCanEdit(role)
	rows, err := tx.Query(ctx,
		`SELECT id, name, description, position FROM topics
		 WHERE workspace_id=$1 ORDER BY position`,
		workspaceID,
	)
	if err != nil {
		return workspaceCloneSnapshot{}, err
	}
	for rows.Next() {
		var topic workspaceCloneTopic
		if err := rows.Scan(&topic.id, &topic.name, &topic.description, &topic.position); err != nil {
			rows.Close()
			return workspaceCloneSnapshot{}, err
		}
		snapshot.topics = append(snapshot.topics, topic)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return workspaceCloneSnapshot{}, err
	}
	rows.Close()

	// A trashed material is not cloned, so neither are its assets.
	rows, err = tx.Query(ctx,
		`SELECT id, COALESCE(material_id,''), name, purpose, object_path, content_type, size_bytes,
			thumbnail_bytes, status, COALESCE(etag,''), created_at, completed_at
		 FROM editor_assets a
		 -- Covers copy with what they cover (copyCoverTx).
		 WHERE workspace_id=$1 AND status='ready' AND trashed_at IS NULL AND assignment_id IS NULL AND purpose<>'cover'
		   AND (material_id IS NULL OR EXISTS (
			SELECT 1 FROM materials m LEFT JOIN materials p ON p.id=m.parent_material_id
			WHERE m.id=a.material_id AND m.trashed_at IS NULL AND ($2 OR NOT COALESCE(p.hidden, m.hidden))
				AND COALESCE(p.assignment_id, m.assignment_id) IS NULL))
		 ORDER BY created_at`,
		workspaceID, seeHidden,
	)
	if err != nil {
		return workspaceCloneSnapshot{}, err
	}
	for rows.Next() {
		var asset workspaceCloneAsset
		if err := rows.Scan(
			&asset.oldID,
			&asset.materialID,
			&asset.name,
			&asset.purpose,
			&asset.objectPath,
			&asset.contentType,
			&asset.sizeBytes,
			&asset.thumbnailBytes,
			&asset.status,
			&asset.etag,
			&asset.createdAt,
			&asset.completedAt,
		); err != nil {
			rows.Close()
			return workspaceCloneSnapshot{}, err
		}
		asset.newID = copiedAssetID(asset.oldID)
		snapshot.bytes += asset.sizeBytes + asset.thumbnailBytes
		snapshot.assets = append(snapshot.assets, asset)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return workspaceCloneSnapshot{}, err
	}
	rows.Close()

	// A hidden film goes with an item of the workspace that shows it to them.
	if snapshot.files, err = snapshotCloneFilesTx(ctx, tx, `f.workspace_id=$1 AND ($2 OR NOT f.hidden OR EXISTS (
			SELECT 1 FROM file_links l JOIN materials m ON m.id=l.material_id LEFT JOIN materials p ON p.id=m.parent_material_id
			WHERE l.file_id=f.id AND l.opens AND l.shown AND m.workspace_id=$1 AND m.trashed_at IS NULL
				AND NOT COALESCE(p.hidden, m.hidden) AND COALESCE(p.assignment_id, m.assignment_id) IS NULL))
		ORDER BY f.added_at`, workspaceID, seeHidden); err != nil {
		return workspaceCloneSnapshot{}, err
	}
	for _, file := range snapshot.files {
		snapshot.bytes += file.sizeBytes + file.sourceBytes + int64(file.thumbnailBytes)
	}

	rows, err = tx.Query(ctx,
		`SELECT `+materialColsM+`
		 FROM materials m LEFT JOIN materials p ON p.id=m.parent_material_id
		 WHERE m.workspace_id=$1 AND m.trashed_at IS NULL AND ($2 OR NOT COALESCE(p.hidden, m.hidden))
			AND m.assignment_id IS NULL
		 ORDER BY m.created_at`,
		workspaceID, seeHidden,
	)
	if err != nil {
		return workspaceCloneSnapshot{}, err
	}
	// Ids are minted up front so a note's references can point at the clones
	// of its embedded rows before either is inserted.
	materialIDs := map[string]string{}
	for rows.Next() {
		material, err := scanMaterial(rows)
		if err != nil {
			rows.Close()
			return workspaceCloneSnapshot{}, err
		}
		materialIDs[material.ID] = uid("mat")
		snapshot.materials = append(snapshot.materials, workspaceCloneMaterial{
			material: material,
			newID:    materialIDs[material.ID],
			content:  material.Content,
		})
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return workspaceCloneSnapshot{}, err
	}
	rows.Close()
	// A material whose stored content the current rules refuse, or that is
	// over the material size caps, is left out, and the cloner is told how
	// many files were (Epo 2026-10-20); the source stays as it is. A note and
	// the rows it embeds go together, counted once: a copy of one without the
	// other would hold a reference to no row.
	left := map[string]bool{}
	for _, m := range snapshot.materials {
		metrics, err := materialdoc.Metrics(m.content)
		if err == nil {
			err = metrics.LimitError()
		}
		if errors.Is(err, materialdoc.ErrInvalid) {
			left[m.material.ID] = true
		} else if err != nil {
			return workspaceCloneSnapshot{}, err
		}
	}
	for _, m := range snapshot.materials {
		if left[m.material.ID] && m.material.ParentMaterialID != "" {
			left[m.material.ParentMaterialID] = true
		}
	}
	kept := snapshot.materials[:0]
	for _, m := range snapshot.materials {
		if left[m.material.ID] || left[m.material.ParentMaterialID] {
			left[m.material.ID] = true
			delete(materialIDs, m.material.ID)
			if m.material.ParentMaterialID == "" {
				snapshot.skipped++
			}
			continue
		}
		kept = append(kept, m)
	}
	snapshot.materials = kept
	snapshot.materialIDs = materialIDs
	assets := snapshot.assets[:0]
	for _, asset := range snapshot.assets {
		if left[asset.materialID] {
			snapshot.bytes -= asset.sizeBytes
			continue
		}
		if asset.sizeBytes > limits.EditorAssetBytes(asset.purpose) {
			snapshot.bytes -= asset.sizeBytes + asset.thumbnailBytes
			snapshot.skipped++
			continue
		}
		assets = append(assets, asset)
	}
	snapshot.assets = assets
	assetIDs := make(map[string]string, len(snapshot.assets))
	for _, asset := range snapshot.assets {
		assetIDs[asset.oldID] = asset.newID
	}

	for i := range snapshot.materials {
		materialSnapshot := &snapshot.materials[i]
		cardIDMap := map[string]string{}
		if materialSnapshot.material.Kind == "flashcards" {
			materialSnapshot.content, materialSnapshot.cardIDs, err = rewriteCardIDsWithMap(
				materialSnapshot.content, cardIDMap,
			)
			if err != nil {
				return workspaceCloneSnapshot{}, err
			}
		}
		if materialSnapshot.material.Kind == "note" {
			materialSnapshot.content, err = materialdoc.RewriteMaterialRefIDs(
				materialSnapshot.content, materialIDs,
			)
			if err != nil {
				return workspaceCloneSnapshot{}, err
			}
		}
		materialSnapshot.content, err = materialdoc.RewriteClonedEditorAssetIDs(
			materialSnapshot.content, assetIDs,
		)
		if err != nil {
			return workspaceCloneSnapshot{}, err
		}
		if materialSnapshot.content, err = cloneMentions(
			materialSnapshot.content, map[string]bool{actorID: true},
		); err != nil {
			return workspaceCloneSnapshot{}, err
		}
		materialSnapshot.metrics, err = materialdoc.Metrics(materialSnapshot.content)
		if err != nil {
			return workspaceCloneSnapshot{}, err
		}
		if err := materialSnapshot.metrics.LimitError(); err != nil {
			return workspaceCloneSnapshot{}, err
		}
		// Recomputed: the clone may have dropped media the source showed.
		materialSnapshot.preview, err = materialdoc.Preview(
			string(materialSnapshot.material.Kind), materialSnapshot.content,
		)
		if err != nil {
			return workspaceCloneSnapshot{}, err
		}
		sizeBytes, err := storageJSONSizeTx(
			ctx, tx, materialSnapshot.content,
		)
		if err != nil {
			return workspaceCloneSnapshot{}, err
		}
		materialSnapshot.sizeBytes = sizeBytes
		snapshot.bytes += sizeBytes
	}

	return snapshot, nil
}

// CloneWorkspace deep-copies a shared workspace (topics, files, materials,
// fresh card stats, retrieval index) into a new workspace owned by userID. Blob
// objects are shared rather than duplicated: the clone copies blob_path and
// editor asset object paths, and locks their refcount rows through commit. The
// object survives until its last holder is gone, so deleting either workspace no
// longer leaks or destroys the other's bytes. The clone lands private regardless
// of the source's visibility. The copy takes its name, description, icon, tags
// and cover from input, which the clone dialog prefills from the source. It
// drops the thumbnails and the skipped count (CloneWorkspaceThumbnails has
// both), so a test asserting a skip calls that one.
func (s *Store) CloneWorkspace(ctx context.Context, userID, srcID string, input WorkspaceCreate) (Workspace, error) {
	workspace, _, _, err := s.CloneWorkspaceThumbnails(ctx, userID, srcID, input)
	return workspace, err
}

// cloneKind is a clone's kind (Epo 2026-11-04, board U3): an owner's or editor
// member's keeps the source's; anyone else's is personal, so a link or public
// editor's copy of a class is theirs alone.
func cloneKind(source WorkspaceKind, member WorkspaceRole) WorkspaceKind {
	if RoleCanEdit(member) {
		return source
	}
	return WorkspacePersonal
}

// ThumbnailCopy is a thumbnail a clone copies under its own file id once it
// has committed (openwiki/thumbnails.md): a key's path may only name a file of
// the same workspace, since sharing the source key would show the source
// file's id, and so its workspace, to the clone's readers (the owner's own
// clone too: a link workspace cloned into a public one).
type ThumbnailCopy struct {
	FileID string // the clone's file
	From   string // the source file's key
	To     string // thumbs/{FileID}/{same hash}.webp
	// Bytes is the source's charged size, which the copy is charged too: 0
	// for a thumbnail from before migration 0212, redrawn on its next open.
	Bytes int32
}

// CloneWorkspaceThumbnails is CloneWorkspace, also returning the thumbnails
// the caller copies after the commit and how many files it left out (stored
// content the current rules refuse, a file, picture or clip past the cloner's
// per-file cap, films from elsewhere that do not fit).
func (s *Store) CloneWorkspaceThumbnails(ctx context.Context, userID, srcID string, input WorkspaceCreate) (Workspace, []ThumbnailCopy, int, error) {
	if input.IconID != nil && !ValidIconID(*input.IconID) {
		return Workspace{}, nil, 0, ErrNotFound
	}
	payer := clonePayerLock(userID)
	var newID string
	var copies []ThumbnailCopy
	var skipped int
	err := func() error {
		// A workspace snapshot owns the hierarchy fence so contained material
		// deletion cannot race its counter and blob-reference copy.
		conn, unlock, err := s.lockCloneSources(ctx, []cloneSourceLock{{
			key: cloneSourceLockKey("workspace", srcID),
		}, payer})
		if err != nil {
			return err
		}
		defer unlock()
		return retryClone(ctx, func() (err error) {
			newID, copies, skipped, err = s.cloneWorkspaceOnce(ctx, conn, userID, srcID, input)
			return err
		})
	}()
	if err != nil {
		return Workspace{}, nil, 0, err
	}
	// Read with the fence's connection back in the pool (as below for files
	// and materials): holding it across a second acquire lets a few
	// concurrent clones take every connection and stall the API.
	workspace, err := s.GetWorkspace(ctx, userID, newID)
	return workspace, copies, skipped, err
}

// SetCloneThumbnail points a cloned file at its copied thumbnail, charged to
// the clone's payer. A file that is gone, trashed or already captured takes
// nothing, and the copy is queued for deletion at once.
func (s *Store) SetCloneThumbnail(ctx context.Context, copied ThumbnailCopy) error {
	fileID, key := copied.FileID, copied.To
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	tag, err := tx.Exec(ctx, `UPDATE files SET thumbnail_key=$2, thumbnail_bytes=$3
		WHERE id=$1 AND thumbnail_key IS NULL AND trashed_at IS NULL`, fileID, key, copied.Bytes)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		if err := s.EnqueueBlobDeletionTx(ctx, tx, 0, key); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

type cloneTxStarter interface {
	BeginTx(context.Context, pgx.TxOptions) (pgx.Tx, error)
}

// cloneAttempts bounds a clone transaction that fails on a serialization
// error (40001, 40P01). Clones queue behind each other on their fences, so
// this is a backstop; once spent, the user hears the source changed and can
// clone again.
const cloneAttempts = 3

// cloneRetried sees each serialization failure a clone runs again after
// (tests count them).
var cloneRetried = func(error) {}

// retryClone runs one clone transaction, again after a serialization error,
// at most cloneAttempts times in all.
func retryClone(ctx context.Context, once func() error) error {
	for attempt := 0; ; attempt++ {
		err := once()
		if !isRetryableTransactionError(err) {
			return err
		}
		if attempt+1 == cloneAttempts {
			return fmt.Errorf("%w: %w", ErrCloneSourceChanged, err)
		}
		cloneRetried(err)
		if err := waitCloneRetry(ctx, attempt); err != nil {
			return err
		}
	}
}

// clonePayerLock queues the clones one account pays for behind each other, so
// they never collide on its storage counter. The cloner pays for every copy
// (Sam 2026-10-18).
func clonePayerLock(actorID string) cloneSourceLock {
	return cloneSourceLock{key: "clone-payer:" + actorID}
}

func waitCloneRetry(ctx context.Context, attempt int) error {
	delay := 5 * time.Millisecond * time.Duration(1<<min(attempt, 5))
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func (s *Store) cloneWorkspaceOnce(
	ctx context.Context,
	starter cloneTxStarter,
	userID, srcID string,
	input WorkspaceCreate,
) (string, []ThumbnailCopy, int, error) {
	tx, err := starter.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return "", nil, 0, err
	}
	defer tx.Rollback(ctx)

	// Repeatable read gives the clone one self-consistent source snapshot without
	// locking live workspace/material rows. A clone deliberately accepts a stale
	// SQL projection and must never wait for Yjs persistence or projection.
	src, err := s.scanWorkspace(tx.QueryRow(ctx, `SELECT `+wsCols+wsFrom+`
		WHERE w.id=$1
		  AND owner.deleted_at IS NULL
		  AND owner.deletion_requested_at IS NULL`, srcID))
	if isNoRows(err) {
		return "", nil, 0, ErrNotFound
	}
	if err != nil {
		return "", nil, 0, err
	}
	if err := lockCloneAccountsTx(ctx, tx, src.OwnerUserID, userID); err != nil {
		return "", nil, 0, HideOtherAccountLock(err, userID)
	}
	if err := assertCloneSourceTx(ctx, tx, userID, srcID); err != nil {
		return "", nil, 0, err
	}
	limits, err := s.gateWorkspacesTx(ctx, tx, userID)
	if err != nil {
		return "", nil, 0, err
	}
	// The target account lock above freezes both its current plan and its
	// history-retention limit before we select any source revisions. Otherwise a
	// concurrent downgrade could prune old history and the clone could restore
	// the larger pre-downgrade snapshot afterward.
	snapshot, err := s.snapshotWorkspaceForClone(ctx, tx, srcID, userID, limits)
	if err != nil {
		return "", nil, 0, err
	}
	// The cloner's plan caps each file as it caps an upload (Epo 2026-10-12):
	// a file past it is left out and counted with the skipped materials (Epo
	// 2026-10-20), while a single file clone refuses it with file_too_large.
	files := snapshot.files[:0]
	for _, file := range snapshot.files {
		if file.sizeBytes > limits.FileBytes(file.name) {
			snapshot.bytes -= file.sizeBytes + file.sourceBytes
			snapshot.skipped++
			continue
		}
		files = append(files, file)
	}
	snapshot.files = files
	// Physical paths are shared, so keep the refcount rows locked until the clone
	// references commit. A concurrent last-reference delete then happens either
	// before this repeatable-read snapshot or after the clone is durable.
	if err := lockCloneBlobPathsTx(ctx, tx, workspaceCloneBlobPaths(snapshot)); err != nil {
		return "", nil, 0, err
	}
	if len(snapshot.files) > limits.FilesPerWorkspace {
		return "", nil, 0, &FileLimitExceededError{
			WorkspaceID: srcID,
			Used:        0,
			Requested:   len(snapshot.files),
			Limit:       limits.FilesPerWorkspace,
			Kind:        "workspace",
		}
	}
	// The copy takes the cloner's plan's topic cap, as it takes the file cap.
	if len(snapshot.topics) > limits.TopicsPerWorkspace {
		return "", nil, 0, ErrTooManyTopics
	}
	if err := s.gateStorageTx(ctx, tx, userID, snapshot.bytes); err != nil {
		return "", nil, 0, err
	}

	newID := uid("ws")
	// The clone inherits the source's embedding pin instead of taking the current
	// default. cloneRetrievalIndex copies vectors verbatim rather than
	// re-embedding, so the copy is already in the source's space; giving the new
	// workspace a different pin would mean every future upload landed in one
	// space and every query was embedded in the other, with no error and no way
	// back short of a reindex.
	var srcEmbed workspaceEmbedding
	if err := tx.QueryRow(ctx,
		`SELECT embedding_provider_slug, embedding_model_slug, embedding_model_version, embedding_dim
		   FROM workspaces WHERE id = $1`, srcID,
	).Scan(&srcEmbed.Pin.ProviderSlug, &srcEmbed.Pin.ModelSlug, &srcEmbed.Pin.Version, &srcEmbed.Dim); err != nil {
		return "", nil, 0, err
	}
	member, _, err := workspaceRoles(ctx, tx, userID, srcID)
	if err != nil {
		return "", nil, 0, err
	}
	if err := s.insertWorkspaceTx(ctx, tx, newID, userID, input.Name, input.Tags, cloneKind(src.Kind, member), srcEmbed); err != nil {
		return "", nil, 0, err
	}
	// The dialog prefills the source's cover; an image one must be the
	// source's, which the copy gets as its own row (copyCoverTx). Once that
	// image is gone the copy has no cover and shows its default look.
	if input.Cover.IsImage() {
		if !keepsImage(src.Cover, input.Cover) {
			return "", nil, 0, ErrCoverImage
		}
		copied, err := s.copyCoverTx(ctx, tx, input.Cover, coverOwner{workspaceID: srcID}, coverOwner{workspaceID: newID}, userID)
		if err != nil {
			return "", nil, 0, err
		}
		input.Cover = copied
	}
	if input.IconAsset != "" {
		if input.IconAsset != src.IconAsset {
			return "", nil, 0, ErrCoverImage
		}
		icon, err := s.copyCoverTx(ctx, tx, &cover.Cover{Style: cover.StyleImage, Asset: src.IconAsset}, coverOwner{workspaceID: srcID}, coverOwner{workspaceID: newID}, userID)
		if err != nil {
			return "", nil, 0, err
		}
		if icon != nil {
			if _, err = tx.Exec(ctx, `UPDATE workspaces SET icon_asset_id=$2 WHERE id=$1`, newID, icon.Asset); err != nil {
				return "", nil, 0, err
			}
		}
	}
	if err := setWorkspaceAppearanceTx(ctx, tx, newID, input); err != nil {
		return "", nil, 0, err
	}

	// Topics (old id -> new id).
	topicMap := map[string]string{}
	{
		for _, c := range snapshot.topics {
			nid := uid("tp")
			topicMap[c.id] = nid
			if _, err := tx.Exec(ctx, `INSERT INTO topics (id, workspace_id, name, description, position) VALUES ($1,$2,$3,$4,$5)`,
				nid, newID, c.name, c.description, c.position); err != nil {
				return "", nil, 0, err
			}
		}
	}

	// Files. Parse-zip and caption object keys are owned by artifact_cache and
	// are not copied.
	fileMap := map[string]string{}
	var thumbnailCopies []ThumbnailCopy
	for _, f := range snapshot.files {
		nid := uid("f")
		fileMap[f.id] = nid
		var topicID *string
		if f.topicID != nil {
			if mapped, ok := topicMap[*f.topicID]; ok {
				topicID = &mapped
			}
		}
		thumbnail, err := insertCloneFileTx(ctx, tx, f, nid, newID, userID, topicID, f.name, f.position)
		if err != nil {
			return "", nil, 0, err
		}
		if thumbnail != nil {
			thumbnailCopies = append(thumbnailCopies, *thumbnail)
		}
	}

	// A film the workspace's items link from elsewhere (it was moved away)
	// follows as a file too, when the cloner reads it.
	filmMap := maps.Clone(fileMap)
	var elsewhere []string
	for _, m := range snapshot.materials {
		if m.material.Kind != "note" && m.material.Kind != "flashcards" && m.material.Kind != "quiz" {
			continue
		}
		linked, err := contentFilms(m.content)
		if err != nil {
			return "", nil, 0, err
		}
		elsewhere = append(elsewhere, slices.DeleteFunc(linked, func(id string) bool { return filmMap[id] != "" })...)
	}
	reads := s.takesFilm(ctx, tx, userID)
	films, err := s.planFilms(ctx, tx, limits, filmTarget{workspaceID: newID, ownerID: userID}, elsewhere,
		func(f linkedFilm) (bool, error) {
			// Left out above: trashed, hidden from the cloner or over the cap.
			if f.workspaceID == srcID {
				return false, nil
			}
			return reads(f)
		})
	if err != nil {
		return "", nil, 0, err
	}
	// Before the items that link them, which drop those that do not fit. The
	// items and their pictures are still to be charged.
	pending := snapshot.bytes
	for _, f := range snapshot.files {
		pending -= f.sizeBytes + f.sourceBytes + int64(f.thumbnailBytes)
	}
	copied, refused, err := s.copyFittingFilmsTx(ctx, tx, filmCopies{
		actorID: userID, workspaceID: newID, sources: films.copies, links: films.links, pending: max(pending, 0),
	})
	if err != nil {
		return "", nil, 0, err
	}
	thumbnailCopies = append(thumbnailCopies, copied...)
	snapshot.skipped += len(films.over)
	if refused != nil {
		snapshot.skipped += len(films.copies)
	}
	maps.Copy(filmMap, films.links)

	// Materials (clone lands private; retained history shares the same fresh
	// asset/card ID maps as current content, while comments are not copied).
	written := map[string]string{}
	{
		// Parents first: an embedded row references its note through a FK.
		ordered := make([]workspaceCloneMaterial, 0, len(snapshot.materials))
		for _, materialSnapshot := range snapshot.materials {
			if materialSnapshot.material.ParentMaterialID == "" {
				ordered = append(ordered, materialSnapshot)
			}
		}
		for _, materialSnapshot := range snapshot.materials {
			if materialSnapshot.material.ParentMaterialID != "" {
				ordered = append(ordered, materialSnapshot)
			}
		}
		for _, materialSnapshot := range ordered {
			mt := materialSnapshot.material
			nid := materialSnapshot.newID
			var parentID *string
			title := mt.Title
			if mt.ParentMaterialID != "" {
				title = embeddedName()
				for _, candidate := range snapshot.materials {
					if candidate.material.ID == mt.ParentMaterialID {
						parentID = &candidate.newID
					}
				}
			}
			var topicID *string
			if mt.TopicID != nil {
				if mapped, ok := topicMap[*mt.TopicID]; ok {
					topicID = &mapped
				}
			}
			content := materialSnapshot.content
			metrics, preview := materialSnapshot.metrics, materialSnapshot.preview
			if mt.Kind == "note" || mt.Kind == "flashcards" || mt.Kind == "quiz" {
				// A linked film follows its file's copy
				// (file ids are all one length).
				if content, err = materialdoc.RewriteFilmFileIDs(content, filmMap); err != nil {
					return "", nil, 0, err
				}
				// Counted again: a film not copied is dropped, and it may
				// have been a set's only visual or one of a note's blocks.
				if content != materialSnapshot.content {
					if metrics, err = materialdoc.Metrics(content); err != nil {
						return "", nil, 0, err
					}
					if preview, err = materialdoc.Preview(string(mt.Kind), content); err != nil {
						return "", nil, 0, err
					}
				}
			}
			if mt.Kind == "quiz" {
				// Questions' own topics follow the topics' new ids (topic ids
				// are all one length, so the size counted above holds).
				if content, err = materialdoc.RewriteQuestionTopics(content, topicMap); err != nil {
					return "", nil, 0, err
				}
			}
			written[nid] = content
			createdAt := time.Now().UTC()
			// The attribution footer travels with the copy: dropping it would
			// strip the source books' licence credit.
			var provenance []byte
			if mt.Provenance != nil {
				provenance, err = json.Marshal(mt.Provenance)
				if err != nil {
					return "", nil, 0, err
				}
			}
			if _, err := tx.Exec(ctx, `INSERT INTO materials
				(id, created_by, owner_user_id, workspace_id, workspace_name, kind, title, content,
					 topic_id, position, scope_topics, scope_file_names, privacy, color, node_count, max_depth, updated_at, revision, updated_by, provenance,
					 parent_material_id, preview, hidden, note_font)
				VALUES ($1,$2,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'private',$12,$13,$14,$15,$16,$2,$17,$18,$19,$20,$21)`,
				nid, userID, newID, input.Name, mt.Kind, title, json.RawMessage(content), topicID,
				mt.Position, mt.ScopeTopics, mt.ScopeFileNames, mt.Color, metrics.NodeCount,
				metrics.MaxDepth, createdAt, mt.Revision, provenance, parentID, preview, mt.Hidden, mt.NoteFont); err != nil {
				return "", nil, 0, err
			}
			if err := linkContentFilmsTx(ctx, tx, nid, userID, content); err != nil {
				return "", nil, 0, err
			}
			if err := s.cloneMaterialCoverTx(ctx, tx, mt, coverOwner{workspaceID: newID, materialID: nid}, userID); err != nil {
				return "", nil, 0, err
			}
			for _, cid := range materialSnapshot.cardIDs {
				if _, err := tx.Exec(ctx, `INSERT INTO flashcard_cards (card_id, material_id) VALUES ($1,$2)`,
					cid, nid); err != nil {
					return "", nil, 0, err
				}
			}
		}
	}

	// Ready editor assets are logical resources too. Their blob paths remain
	// shared, but each clone receives a new asset row and therefore its own
	// quota charge, and each names the clone of its material. Material content
	// was rewritten to these IDs in the snapshot phase.
	for _, asset := range snapshot.assets {
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose, object_path,
			 content_type, size_bytes, status, etag, created_at, completed_at, thumbnail_key, thumbnail_bytes, board)
			VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,'ready',$10,$11,$12,
			 (SELECT thumbnail_key FROM editor_assets WHERE id=$13),
			 (SELECT COALESCE(sum(thumbnail_bytes), 0) FROM editor_assets WHERE id=$13),
			 (SELECT board FROM editor_assets WHERE id=$13))`,
			asset.newID, newID, nullStr(snapshot.materialIDs[asset.materialID]), userID, asset.name, asset.purpose,
			asset.objectPath, asset.contentType, asset.sizeBytes, asset.etag,
			asset.createdAt, asset.completedAt, asset.oldID); err != nil {
			return "", nil, 0, err
		}
	}

	// The index follows files and notes; a note the source had not indexed yet,
	// or whose copy reads differently (mentions turned plain, a question its
	// quiz left out), starts dirty so the scheduler builds its index in the
	// clone. Compared as written, once every row's copy is final.
	sourceItems, copyItems := map[string]string{}, map[string]string{}
	for _, m := range snapshot.materials {
		if m.material.ParentMaterialID != "" {
			sourceItems[m.material.ID], copyItems[m.newID] = m.material.Content, written[m.newID]
		}
	}
	indexedMaterials := map[string]string{}
	for _, m := range snapshot.materials {
		if m.material.Kind != "note" {
			continue
		}
		same, err := sameIndexText(m.material.Content, sourceItems, written[m.newID], copyItems)
		if err != nil {
			return "", nil, 0, err
		}
		if same {
			indexedMaterials[m.material.ID] = m.newID
		}
	}
	// Notes' indexes copy here; files' in the background (Epo 2026-10-28).
	if _, err := cloneRetrievalIndex(ctx, tx, srcID, newID, nil, indexedMaterials); err != nil {
		return "", nil, 0, err
	}
	if _, _, err := queueIndexCopiesTx(ctx, tx, userID, srcID, newID, fileMap); err != nil {
		return "", nil, 0, err
	}
	if _, err := tx.Exec(ctx, `UPDATE materials m SET index_dirty_at=now()
		WHERE m.workspace_id=$1 AND m.kind='note'
		  AND NOT EXISTS (SELECT 1 FROM rag_material_contents mc WHERE mc.material_id=m.id)`, newID); err != nil {
		return "", nil, 0, err
	}

	if err := tx.Commit(ctx); err != nil {
		return "", nil, 0, err
	}
	return newID, thumbnailCopies, snapshot.skipped, nil
}

// cloneRetrievalIndex gives copied files and notes the source's ready index,
// inside the same transaction as the content it describes. Content the target
// workspace already holds (always, for a copy into the source's own
// workspace) is shared, as duplicate files share one index; other content is
// copied, chunks, vectors and summaries, when both workspaces embed in the
// same space: pure SQL where re-ingesting would mean paying for the parse and
// the embeddings again. It returns the copies that got an index; the caller
// handles the rest (a target held content still processing, or another pin).
//
// The source pin names the vector table on both sides of the copy. An empty
// workspace has no vectors, so the table is resolved only once there is
// content; a fixture pin that is not in the allowlist can still clone.
func cloneRetrievalIndex(ctx context.Context, tx pgx.Tx, srcID, dstID string, fileMap, materialMap map[string]string) (map[string]bool, error) {
	indexed := map[string]bool{}
	oldFiles, newFiles := unzipIDs(fileMap)
	oldMaterials, newMaterials := unzipIDs(materialMap)
	// A note's index travels only while it is current: an edit since it was
	// built (dirty), a job rebuilding it or a failed one leave it behind the
	// note's text, so its copy is indexed afresh instead.
	if len(oldMaterials) > 0 {
		current := map[string]string{}
		rows, err := tx.Query(ctx, `SELECT id FROM materials WHERE id = ANY($1::text[])
			AND index_dirty_at IS NULL AND index_job_id IS NULL AND index_error IS NULL`, oldMaterials)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, err
			}
			current[id] = materialMap[id]
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
		oldMaterials, newMaterials = unzipIDs(current)
	}
	if len(oldFiles) == 0 && len(oldMaterials) == 0 {
		return indexed, nil
	}
	var pin models.Pin
	var samePin bool
	if err := tx.QueryRow(ctx, `SELECT a.embedding_provider_slug, a.embedding_model_slug, a.embedding_model_version,
			(a.embedding_provider_slug, a.embedding_model_slug, a.embedding_model_version, a.embedding_dim)
			IS NOT DISTINCT FROM (b.embedding_provider_slug, b.embedding_model_slug, b.embedding_model_version, b.embedding_dim)
		FROM workspaces a, workspaces b WHERE a.id=$1 AND b.id=$2`, srcID, dstID).
		Scan(&pin.ProviderSlug, &pin.ModelSlug, &pin.Version, &samePin); err != nil {
		return nil, err
	}
	// Files and notes alias canonical content rows (old id -> the target's).
	contentMap := map[string]string{}
	copies := map[string]string{}
	rows, err := tx.Query(ctx, `
		SELECT rc.id, dst.id, dst.status FROM rag_contents rc
		LEFT JOIN rag_contents dst ON dst.workspace_id=$4 AND dst.content_hash=rc.content_hash
		WHERE rc.workspace_id=$3 AND rc.status='ready' AND (
			rc.id IN (SELECT content_id FROM rag_file_contents WHERE file_id = ANY($1::text[]))
			OR rc.id IN (SELECT content_id FROM rag_material_contents WHERE material_id = ANY($2::text[])))`,
		oldFiles, oldMaterials, srcID, dstID)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var oldContentID string
		var held, heldStatus *string
		if err := rows.Scan(&oldContentID, &held, &heldStatus); err != nil {
			rows.Close()
			return nil, err
		}
		switch {
		case held != nil && *heldStatus == "ready":
			contentMap[oldContentID] = *held
		case held == nil && samePin:
			contentMap[oldContentID] = uid("rgc")
			copies[oldContentID] = contentMap[oldContentID]
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, err
	}
	rows.Close()
	if len(contentMap) == 0 {
		return indexed, nil
	}
	if err := copyRetrievalContents(ctx, tx, dstID, pin, copies); err != nil {
		return nil, err
	}
	oldContents, newContents := unzipIDs(contentMap)
	for _, alias := range []struct {
		table, holder string
		old, fresh    []string
	}{
		{"rag_file_contents", "file_id", oldFiles, newFiles},
		{"rag_material_contents", "material_id", oldMaterials, newMaterials},
	} {
		if len(alias.old) == 0 {
			continue
		}
		rows, err := tx.Query(ctx, `
			WITH hmap(old_id, new_id) AS (SELECT * FROM unnest($1::text[], $2::text[])),
			     cmap(old_id, new_id) AS (SELECT * FROM unnest($3::text[], $4::text[]))
			INSERT INTO `+alias.table+` (`+alias.holder+`, workspace_id, content_id)
			SELECT h.new_id, $5, c.new_id
			FROM `+alias.table+` src
			JOIN hmap h ON h.old_id = src.`+alias.holder+`
			JOIN cmap c ON c.old_id = src.content_id
			RETURNING `+alias.holder,
			alias.old, alias.fresh, oldContents, newContents, dstID)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				rows.Close()
				return nil, err
			}
			indexed[id] = true
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return nil, err
		}
	}
	// A copied note index keeps the blocks it was chunked from: the baseline
	// the note's pending changes are measured against.
	if len(oldMaterials) > 0 {
		if _, err := tx.Exec(ctx, `UPDATE materials m SET indexed_blocks=src.indexed_blocks
			FROM unnest($1::text[], $2::text[]) AS h(old_id, new_id)
			JOIN materials src ON src.id = h.old_id
			WHERE m.id = h.new_id
			  AND EXISTS (SELECT 1 FROM rag_material_contents mc WHERE mc.material_id = m.id)`,
			oldMaterials, newMaterials); err != nil {
			return nil, err
		}
	}
	return indexed, nil
}

// copyRetrievalContents copies ready content rows (old id -> new id) with
// their chunks, vectors and summaries into dstID.
func copyRetrievalContents(ctx context.Context, tx pgx.Tx, dstID string, pin models.Pin, copies map[string]string) error {
	if len(copies) == 0 {
		return nil
	}
	oldContents, newContents := unzipIDs(copies)
	vectors, err := vectorTable(pin)
	if err != nil {
		return err
	}
	// rag_contents is unique per workspace and content hash: an ingest that
	// added this content to the target after the snapshot conflicts here. That
	// is a serialization failure (PostgreSQL reports it as one under
	// serializable), so the clone retries on a snapshot that holds the content.
	if _, err := tx.Exec(ctx, `
		WITH cmap(old_id, new_id) AS (SELECT * FROM unnest($1::text[], $2::text[]))
		INSERT INTO rag_contents (id, workspace_id, content_hash, status,
			embedding_provider_slug, embedding_model_slug, embedding_model_version, embedding_dim,
			source_sha256, pipeline_identity)
		SELECT c.new_id, $3, rc.content_hash, rc.status,
		       rc.embedding_provider_slug, rc.embedding_model_slug, rc.embedding_model_version, rc.embedding_dim,
		       rc.source_sha256, rc.pipeline_identity
		FROM rag_contents rc JOIN cmap c ON c.old_id = rc.id
		WHERE rc.status='ready'`,
		oldContents, newContents, dstID); isUniqueViolation(err) {
		return &pgconn.PgError{Code: "40001", Message: "clone index raced an ingest of the same content"}
	} else if err != nil {
		return err
	}
	// Dest chunk ids are derived from the new content id + donor chunk id so
	// the vector copy can recompute them and pair each embedding with its
	// passage; the content id is fresh, so they are unique however often one
	// source is copied. (copy_content_from_donor in
	// pipeline/pipeline/retrieval/store.py salts with the dest workspace, which
	// holds one content row per content hash.)
	const newChunkID = `'rc_' || substr(md5(m.new_id || c.id), 1, 12)`
	if _, err := tx.Exec(ctx, `
	WITH cmap(old_id, new_id) AS (SELECT * FROM unnest($1::text[], $2::text[]))
	INSERT INTO rag_chunks
		(id, content_id, chunk_idx, section_path, text, indexed_text,
		 token_count, page_start, page_end, regions, lang, search,
		 confidence, confidence_reasons)
	SELECT `+newChunkID+`,
	       m.new_id, c.chunk_idx, c.section_path, c.text, c.indexed_text,
	       c.token_count, c.page_start, c.page_end, c.regions, c.lang, c.search,
	       c.confidence, c.confidence_reasons
	FROM rag_chunks c JOIN cmap m ON m.old_id = c.content_id`,
		oldContents, newContents); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `
	WITH cmap(old_id, new_id) AS (SELECT * FROM unnest($1::text[], $2::text[]))
	INSERT INTO `+vectors+` (chunk_id, content_id, embedding)
	SELECT `+newChunkID+`, m.new_id, v.embedding
	FROM rag_chunks c
	JOIN cmap m ON m.old_id = c.content_id
	JOIN `+vectors+` v ON v.chunk_id = c.id`,
		oldContents, newContents); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `
	WITH cmap(old_id, new_id) AS (SELECT * FROM unnest($1::text[], $2::text[]))
	INSERT INTO rag_content_summaries
		(content_id, fingerprint, descriptor, change_share, updated_at, lang, search)
	SELECT c.new_id, s.fingerprint, s.descriptor, s.change_share, s.updated_at, s.lang, s.search
	FROM rag_content_summaries s JOIN cmap c ON c.old_id = s.content_id`,
		oldContents, newContents)
	return err
}

func unzipIDs(m map[string]string) (old, fresh []string) {
	old = make([]string, 0, len(m))
	fresh = make([]string, 0, len(m))
	for o, n := range m {
		old = append(old, o)
		fresh = append(fresh, n)
	}
	return old, fresh
}

// CloneTarget is where a single file or material copy lands and what it is
// called: a workspace the actor edits, optionally filed in one of its
// topics (TopicID) or a topic by name created when missing
// (TopicName), or no workspace for a standalone material.
type CloneTarget struct {
	WorkspaceID string
	TopicID     *string
	TopicName   string
	Name        string
}

// cloneDestination is a CloneTarget admitted inside the clone's transaction.
type cloneDestination struct {
	workspaceID, workspaceName string
	payerID                    string // the copy's bytes are charged here
	topicID                    *string
	members                    map[string]bool // mentions that stay live
}

// lockCloneTargetTx admits a copy's destination in the order every workspace
// write takes, workspace row then accounts: the actor must be the target
// workspace's editor (a frozen owner or actor is refused). The actor pays
// (Sam 2026-10-18). The source owner's account is locked with them.
func (s *Store) lockCloneTargetTx(
	ctx context.Context,
	tx pgx.Tx,
	sourceOwnerID, actorID string,
	target CloneTarget,
) (cloneDestination, error) {
	if target.WorkspaceID == "" {
		return cloneDestination{payerID: actorID}, lockCloneAccountsTx(ctx, tx, sourceOwnerID, actorID)
	}
	ownerID, err := s.storageOwnerTx(ctx, tx, target.WorkspaceID)
	if err != nil {
		return cloneDestination{}, err
	}
	if err := lockCloneAccountsTx(ctx, tx, sourceOwnerID, actorID, ownerID); err != nil {
		return cloneDestination{}, HideOtherAccountLock(err, actorID)
	}
	// The rows are already held; this adds the editor and frozen checks.
	if _, err := s.lockWorkspaceEditorMutationTx(ctx, tx, target.WorkspaceID, actorID); err != nil {
		return cloneDestination{}, err
	}
	dest := cloneDestination{workspaceID: target.WorkspaceID, payerID: actorID, members: map[string]bool{ownerID: true}}
	if dest.topicID, err = s.resolveUploadTopicID(ctx, tx, target.WorkspaceID, target.TopicID, target.TopicName); err != nil {
		return cloneDestination{}, err
	}
	if err := tx.QueryRow(ctx, `SELECT name FROM workspaces WHERE id=$1`, target.WorkspaceID).
		Scan(&dest.workspaceName); err != nil {
		return cloneDestination{}, err
	}
	// The editor check above read membership from the snapshot, which may
	// predate the workspace lock: locking the rows raises a serialization
	// failure (and a retry) when a removal or role change committed since.
	rows, err := tx.Query(ctx, `SELECT user_id FROM workspace_members WHERE workspace_id=$1 FOR SHARE`, target.WorkspaceID)
	if err != nil {
		return cloneDestination{}, err
	}
	defer rows.Close()
	for rows.Next() {
		var member string
		if err := rows.Scan(&member); err != nil {
			return cloneDestination{}, err
		}
		dest.members[member] = true
	}
	return dest, rows.Err()
}

// assertCloneSourceTx is who may copy what sits in a workspace (Epo
// 2026-10-11): members of any role and effective editors, the workspace
// clone's rule. A link or public viewer reads it but does not copy it.
func assertCloneSourceTx(ctx context.Context, tx pgx.Tx, userID, workspaceID string) error {
	member, effective, err := workspaceRoles(ctx, tx, userID, workspaceID)
	if err != nil {
		return err
	}
	if effective == "" {
		return ErrNotFound
	}
	var kind WorkspaceKind
	if err := tx.QueryRow(ctx, `SELECT kind FROM workspaces WHERE id=$1`, workspaceID).Scan(&kind); err != nil {
		return err
	}
	if !CanCloneFrom(kind, member, effective) {
		return ErrForbidden
	}
	return nil
}

// HideOtherAccountLock maps another account's lifecycle lock (deleted,
// deletion-pending or suspended) to not found: a locked owner's workspaces
// and content are gone for everyone else, and a locked payer's state and
// suspension reason are none of a co-editor's business (review C2). The
// actor's own lock, and a frozen payer (whose items read as view-only), pass.
func HideOtherAccountLock(err error, actorID string) error {
	var locked *AccountLockedError
	if errors.As(err, &locked) && locked.UserID != actorID && locked.State != AccountOverQuotaFrozen {
		return ErrNotFound
	}
	return err
}

// CloneFile copies one ready or partial file into a workspace the actor
// edits or, with no target workspace, standalone (Epo 2026-10-27): its
// published bytes (blob shared,
// reference counted), saved edit state, captions, provenance and index, plus
// the thumbnail the caller copies after the commit. The cloner pays.
func (s *Store) CloneFile(ctx context.Context, userID, fileID string, target CloneTarget) (File, []ThumbnailCopy, error) {
	payer := clonePayerLock(userID)
	var newID string
	var copies []ThumbnailCopy
	err := func() error {
		// Copies of one file queue on its fence, so they never collide on its
		// blob references.
		conn, unlock, err := s.lockContainedCloneSource(ctx, "file", fileID, false, payer)
		if err != nil {
			return err
		}
		defer unlock()
		return retryClone(ctx, func() (err error) {
			newID, copies, err = s.cloneFileOnce(ctx, conn, userID, fileID, target)
			return err
		})
	}()
	if err != nil {
		return File{}, nil, err
	}
	file, err := s.GetFile(ctx, newID)
	return file, copies, err
}

func (s *Store) cloneFileOnce(ctx context.Context, starter cloneTxStarter, userID, fileID string, target CloneTarget) (string, []ThumbnailCopy, error) {
	// Repeatable read: one consistent snapshot of the file, its saved state
	// and its index, without waiting on collaboration.
	tx, err := starter.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return "", nil, err
	}
	defer tx.Rollback(ctx)
	var sourceWorkspaceID, sourceOwnerID string
	var visible bool
	if err := tx.QueryRow(ctx, `SELECT COALESCE(f.workspace_id, ''), COALESCE(w.user_id, f.user_id),
			workspace_item_visible(f.hidden, f.workspace_id, $2) FROM files f
		LEFT JOIN workspaces w ON w.id=f.workspace_id
		WHERE f.id=$1 AND f.trashed_at IS NULL AND f.bank_question_id IS NULL`, fileID, userID).
		Scan(&sourceWorkspaceID, &sourceOwnerID, &visible); isNoRows(err) {
		return "", nil, ErrNotFound
	} else if err != nil {
		return "", nil, err
	}
	// A standalone file is copied by its owner alone, whose account
	// lockCloneTargetTx checks.
	if sourceWorkspaceID == "" {
		if userID != sourceOwnerID {
			return "", nil, ErrNotFound
		}
	} else {
		err := assertCloneSourceTx(ctx, tx, userID, sourceWorkspaceID)
		// A viewer cannot reach a file hidden from members, so cannot copy it.
		if err == nil && !visible {
			err = ErrNotFound
		}
		if err != nil {
			// Its payer copies what it pays for after losing access (Epo
			// 2026-10-27, D3).
			var payer string
			if scanErr := tx.QueryRow(ctx, `SELECT user_id FROM files WHERE id=$1`, fileID).Scan(&payer); scanErr != nil || payer != userID {
				return "", nil, err
			}
		}
	}
	dest, err := s.lockCloneTargetTx(ctx, tx, sourceOwnerID, userID, target)
	if err != nil {
		return "", nil, HideOtherAccountLock(err, userID)
	}
	files, err := snapshotCloneFilesTx(ctx, tx, `f.id=$1`, fileID)
	if err != nil {
		return "", nil, err
	}
	if len(files) == 0 {
		return "", nil, ErrNotFound
	}
	f := files[0]
	if err := lockCloneBlobPathsTx(ctx, tx, cloneFileBlobPaths(files)); err != nil {
		return "", nil, err
	}
	if dest.workspaceID != "" {
		if err := s.gateWorkspaceFilesTx(ctx, tx, dest.workspaceID, 1); err != nil {
			return "", nil, err
		}
	}
	// The cloner's plan caps one file as it caps an upload (Epo 2026-10-12).
	tier, err := s.effectivePlanTierForUser(ctx, tx, dest.payerID)
	if err != nil {
		return "", nil, err
	}
	limits, err := s.PlanLimits(tier)
	if err != nil {
		return "", nil, err
	}
	if fileCap := limits.FileBytes(f.name); f.sizeBytes > fileCap {
		return "", nil, &FileTooLargeError{LimitBytes: fileCap, Text: sourceupload.IsTextFile(f.name)}
	}
	if err := s.gateStorageTx(ctx, tx, dest.payerID, f.sizeBytes+f.sourceBytes+int64(f.thumbnailBytes)); err != nil {
		return "", nil, err
	}
	nid := uid("f")
	thumbnail, err := insertCloneFileTx(ctx, tx, f, nid, dest.workspaceID, userID, dest.topicID,
		target.Name, time.Now().UnixMicro())
	if err != nil {
		return "", nil, err
	}
	if err := markCreatedTx(ctx, tx, userID, OpenFile, nid); err != nil {
		return "", nil, err
	}
	if f.indexed {
		// The index copies between workspaces only, in the background
		// (queueIndexCopiesTx); a copy into or out of standalone is ingested
		// in its own scope, where a same-owner standalone donor spares the
		// parse.
		indexed, queued := map[string]bool{}, map[string]bool{}
		if sourceWorkspaceID != "" && dest.workspaceID != "" {
			indexed, queued, err = queueIndexCopiesTx(ctx, tx, userID, sourceWorkspaceID, dest.workspaceID, map[string]string{f.id: nid})
			if err != nil {
				return "", nil, err
			}
		}
		if !indexed[nid] && !queued[nid] {
			if err := s.queueCloneIngestTx(ctx, tx, userID, dest.workspaceID, nid, f); err != nil {
				return "", nil, err
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return "", nil, err
	}
	var copies []ThumbnailCopy
	if thumbnail != nil {
		copies = append(copies, *thumbnail)
	}
	return nid, copies, nil
}

// queueCloneIngestTx processes a copied file again, as an upload is, when its
// target embeds in another space than the source and holds no copy of the
// content (or holds one still processing). The actor pays the re-embedding
// and is refused without credits (Epo 2026-10-12); the pipeline's donor path
// reuses the parse where it can. The copy's bytes stay charged while it is
// pending (files are charged whatever their status).
func (s *Store) queueCloneIngestTx(ctx context.Context, tx pgx.Tx, actorID, workspaceID, fileID string, f workspaceCloneFile) error {
	// A processed store-only upload keeps parse_mode 'none' (see reprocessTx),
	// so its copy is parsed the way the source was.
	mode := f.parseMode
	if mode == sourceupload.ParseModeNone && f.everParsed {
		mode = sourceupload.ParseModeFast
	}
	plan, err := sourceupload.BuildProcessingPlan(f.name, f.kind, mode)
	if err != nil {
		return err
	}
	if plan.Route == sourceupload.RouteStoreOnly || f.blobPath == nil {
		// Nothing to process: the copy is stored, not indexed.
		_, err = tx.Exec(ctx, `UPDATE files SET indexed=false WHERE id=$1`, fileID)
		return err
	}
	reservation, err := s.beginIngestSpendTx(ctx, tx, actorID, workspaceID)
	if err != nil {
		return err
	}
	var parser, etag string
	if f.parser != nil {
		parser = *f.parser
	}
	if f.sourceETag != nil {
		etag = *f.sourceETag
	}
	payload, err := s.ingestJobPayload(ctx, tx, actorID, map[string]any{
		"fileId": fileID, "workspaceId": workspaceID, "blobPath": *f.blobPath, "kind": f.kind,
		"parser": parser, "parseMode": mode, "processingPlan": plan,
		"sourceETag": etag, "sourceRevision": f.revision, "reservationId": reservation,
	})
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `INSERT INTO jobs(id,type,payload) VALUES($1,$2,$3)`,
		uid("job"), initialPipelineJobType(plan), payload); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE files SET status='pending', indexed=false WHERE id=$1`, fileID)
	return err
}

// CloneMaterial copies one material into a workspace the actor edits (and
// one of its topics) or, with no workspace, into a private standalone copy.
// A note brings its embedded rows along under fresh ids; flashcards get fresh
// card ids; editor assets get fresh rows over shared blobs; the films it links
// follow as files next to the copy (planFilms). Comments, Yjs state and study
// progress are not copied. The cloner pays. It also returns the film copies'
// thumbnails, which the caller copies after the commit, and what the copy left
// out (contentLeftOut).
func (s *Store) CloneMaterial(ctx context.Context, userID, matID string, target CloneTarget) (Material, MaterialCopied, error) {
	// A canvas is never copied (Epo 2026-11-09), shared or not.
	if src, err := s.GetMaterial(ctx, matID); err == nil && src.Kind == MaterialCanvas {
		return Material{}, MaterialCopied{}, ErrNotFound
	}
	payer := clonePayerLock(userID)
	var newID string
	var copied MaterialCopied
	err := func() error {
		conn, unlock, err := s.lockContainedCloneSource(ctx, "material", matID, false, payer)
		if err != nil {
			return err
		}
		defer unlock()
		return retryClone(ctx, func() (err error) {
			newID, copied, err = s.cloneMaterialOnce(ctx, conn, userID, matID, target)
			return err
		})
	}()
	if err != nil {
		return Material{}, MaterialCopied{}, err
	}
	material, err := s.GetMaterial(ctx, newID)
	return material, copied, err
}

// MaterialCopied is what a copied material brought and left out: how many film
// files it added, their thumbnails to copy, and what it left out.
type MaterialCopied struct {
	Files      int
	Thumbnails []ThumbnailCopy
	Dropped    []DroppedAsset
}

func (s *Store) cloneMaterialOnce(
	ctx context.Context,
	starter cloneTxStarter,
	userID, matID string,
	target CloneTarget,
) (string, MaterialCopied, error) {
	tx, err := starter.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead})
	if err != nil {
		return "", MaterialCopied{}, err
	}
	defer tx.Rollback(ctx)
	src, err := scanMaterial(tx.QueryRow(ctx, `SELECT `+materialCols+`
		FROM materials WHERE id=$1 AND trashed_at IS NULL`, matID))
	if isNoRows(err) {
		return "", MaterialCopied{}, ErrNotFound
	}
	if err != nil {
		return "", MaterialCopied{}, err
	}
	// An embedded row is copied only with its note; a graded quiz's quiz is
	// its assignment's alone.
	if src.ParentMaterialID != "" || src.AssignmentID != "" {
		return "", MaterialCopied{}, ErrNotFound
	}
	if _, err := materialEffectiveAccess(ctx, tx, userID, matID); err != nil {
		return "", MaterialCopied{}, err
	}
	if src.WorkspaceID != "" {
		if err := assertCloneSourceTx(ctx, tx, userID, src.WorkspaceID); err != nil {
			return "", MaterialCopied{}, err
		}
	}
	// Account lifecycle is the only source-side serialization. The material and
	// its workspace remain unlocked so accepted collaboration stores can finish.
	dest, err := s.lockCloneTargetTx(ctx, tx, src.OwnerUserID, userID, target)
	if err != nil {
		return "", MaterialCopied{}, HideOtherAccountLock(err, userID)
	}

	// A note brings its embedded rows along; their references are rewritten
	// to the copies below.
	var embedded []Material
	if src.Kind == "note" {
		childRows, err := tx.Query(ctx, `SELECT `+materialCols+`
			FROM materials WHERE parent_material_id=$1 AND trashed_at IS NULL ORDER BY created_at`, matID)
		if err != nil {
			return "", MaterialCopied{}, err
		}
		for childRows.Next() {
			child, err := scanMaterial(childRows)
			if err != nil {
				childRows.Close()
				return "", MaterialCopied{}, err
			}
			embedded = append(embedded, child)
		}
		childRows.Close()
		if err := childRows.Err(); err != nil {
			return "", MaterialCopied{}, err
		}
	}
	contents := []string{src.Content}
	childIDs := make([]string, 0, len(embedded))
	for _, child := range embedded {
		contents = append(contents, child.Content)
		childIDs = append(childIDs, child.ID)
	}
	limits, err := s.planLimitsTx(ctx, tx, dest.payerID)
	if err != nil {
		return "", MaterialCopied{}, err
	}
	assets, assetIDMap, assetBytes, large, err := snapshotStandaloneCloneAssets(
		ctx, tx, src, childIDs, contents, limits,
	)
	if err != nil {
		return "", MaterialCopied{}, err
	}
	filmIDs, err := contentFilms(contents...)
	if err != nil {
		return "", MaterialCopied{}, err
	}
	films, err := s.planFilms(ctx, tx, limits, filmTarget{workspaceID: dest.workspaceID, ownerID: userID},
		filmIDs, s.takesFilm(ctx, tx, userID))
	if err != nil {
		return "", MaterialCopied{}, err
	}
	maps.Copy(films.over, large)
	var paths []string
	for _, asset := range assets {
		paths = append(paths, asset.objectPath)
	}
	if err := lockCloneBlobPathsTx(ctx, tx, paths); err != nil {
		return "", MaterialCopied{}, err
	}

	// rewrite applies every clone rewrite but the note's references.
	rewrite := func(m Material) (content string, cardIDs []string, err error) {
		content = m.Content
		if m.Kind == "flashcards" {
			if content, cardIDs, err = rewriteCardIDsWithMap(content, map[string]string{}); err != nil {
				return "", nil, err
			}
		}
		if content, err = materialdoc.RewriteClonedEditorAssetIDs(content, assetIDMap); err != nil {
			return "", nil, err
		}
		// Before it is measured: a dropped film leaves the size, the
		// metrics and the preview.
		if content, err = materialdoc.RewriteFilmFileIDs(content, films.links); err != nil {
			return "", nil, err
		}
		content, err = cloneMentions(content, dest.members)
		return content, cardIDs, err
	}
	type materialClone struct {
		src     Material
		newID   string
		content string
		metrics materialdoc.DocumentMetrics
		preview json.RawMessage
		cardIDs []string
	}
	measure := func(clone *materialClone) (int64, error) {
		var err error
		if clone.metrics, err = materialdoc.Metrics(clone.content); err != nil {
			return 0, err
		}
		if err := clone.metrics.LimitError(); err != nil {
			return 0, err
		}
		if clone.preview, err = materialdoc.Preview(string(clone.src.Kind), clone.content); err != nil {
			return 0, err
		}
		return storageJSONSizeTx(ctx, tx, clone.content)
	}
	embeddedIDs := map[string]string{}
	clones := make([]materialClone, 0, len(embedded)+1)
	bytes := assetBytes
	for _, child := range embedded {
		clone := materialClone{src: child, newID: uid("mat")}
		embeddedIDs[child.ID] = clone.newID
		if clone.content, clone.cardIDs, err = rewrite(child); err != nil {
			return "", MaterialCopied{}, err
		}
		size, err := measure(&clone)
		if err != nil {
			return "", MaterialCopied{}, err
		}
		bytes += size
		clones = append(clones, clone)
	}
	root := materialClone{src: src, newID: uid("mat")}
	if root.content, root.cardIDs, err = rewrite(src); err != nil {
		return "", MaterialCopied{}, err
	}
	if src.Kind == "note" {
		if root.content, err = materialdoc.RewriteMaterialRefIDs(root.content, embeddedIDs); err != nil {
			return "", MaterialCopied{}, err
		}
	}
	size, err := measure(&root)
	if err != nil {
		return "", MaterialCopied{}, err
	}
	bytes += size
	if err := s.gateStorageTx(ctx, tx, dest.payerID, bytes); err != nil {
		return "", MaterialCopied{}, err
	}

	copied := MaterialCopied{Files: len(films.copies)}
	for _, clone := range append([]materialClone{root}, clones...) {
		lost, err := contentLeftOut(clone.src.Content, clone.content, films, assetIDMap)
		if err != nil {
			return "", MaterialCopied{}, err
		}
		copied.Dropped = append(copied.Dropped, lost...)
	}

	// Scope names topics and files of the source's workspace: kept only in it.
	scopeTopics, scopeFileNames := []string{}, []string{}
	if dest.workspaceID != "" && dest.workspaceID == src.WorkspaceID {
		scopeTopics, scopeFileNames = src.ScopeTopics, src.ScopeFileNames
	}
	insert := func(clone materialClone, title string, topicID, parentID *string, scopeTopics, scopeFileNames []string) error {
		// Attribution travels with the copy: dropping it would strip the
		// source books' licence credit.
		var provenance []byte
		if clone.src.Provenance != nil {
			var err error
			if provenance, err = json.Marshal(clone.src.Provenance); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO materials
			(id, created_by, owner_user_id, workspace_id, workspace_name, kind, title, content,
			 topic_id, scope_topics, scope_file_names, privacy, color, node_count, max_depth, revision, updated_by,
			 parent_material_id, provenance, preview, hidden, note_font)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'private',$12,$13,$14,$15,$2,$16,$17,$18,$19,$20)`,
			clone.newID, userID, dest.payerID, nullStr(dest.workspaceID), dest.workspaceName, clone.src.Kind,
			title, json.RawMessage(clone.content), topicID, scopeTopics, scopeFileNames, clone.src.Color,
			clone.metrics.NodeCount, clone.metrics.MaxDepth, clone.src.Revision, parentID, provenance,
			clone.preview, clone.src.Hidden && dest.workspaceID != "", clone.src.NoteFont); err != nil {
			return err
		}
		for _, cid := range clone.cardIDs {
			if _, err := tx.Exec(ctx, `INSERT INTO flashcard_cards (card_id, material_id) VALUES ($1,$2)`,
				cid, clone.newID); err != nil {
				return err
			}
		}
		return nil
	}
	if err := insert(root, target.Name, dest.topicID, nil, scopeTopics, scopeFileNames); err != nil {
		return "", MaterialCopied{}, err
	}
	if err := s.cloneMaterialCoverTx(ctx, tx, src, coverOwner{workspaceID: dest.workspaceID, materialID: root.newID}, dest.payerID); err != nil {
		return "", MaterialCopied{}, err
	}
	if err := markCreatedTx(ctx, tx, userID, OpenMaterial, root.newID); err != nil {
		return "", MaterialCopied{}, err
	}
	for _, clone := range clones {
		// An embed's own credits travel with it, like the note's.
		if err := insert(clone, embeddedName(), nil, &root.newID, []string{}, []string{}); err != nil {
			return "", MaterialCopied{}, err
		}
	}
	for _, asset := range assets {
		home := root.newID
		if asset.materialID != src.ID {
			home = embeddedIDs[asset.materialID]
		}
		if _, err := tx.Exec(ctx, `INSERT INTO editor_assets
			(id, workspace_id, material_id, user_id, created_by, name, purpose,
			 object_path, content_type, size_bytes, status, etag, created_at, completed_at, thumbnail_key, thumbnail_bytes, board)
			VALUES ($1,$2,$3,$4,$4,$5,$6,$7,$8,$9,'ready',$10,$11,$12,
			 (SELECT thumbnail_key FROM editor_assets WHERE id=$13),
			 (SELECT COALESCE(sum(thumbnail_bytes), 0) FROM editor_assets WHERE id=$13),
			 (SELECT board FROM editor_assets WHERE id=$13))`,
			asset.newID, nullStr(dest.workspaceID), home, userID, asset.name, asset.purpose, asset.objectPath,
			asset.contentType, asset.sizeBytes, asset.etag, asset.createdAt,
			asset.completedAt, asset.oldID); err != nil {
			return "", MaterialCopied{}, err
		}
	}
	// Each film copy lands as Clone to… places a file (the copy's topic, a
	// position of now), keeping its name and hidden flag. Gated here, once the
	// storage gated above is taken up.
	if copied.Thumbnails, err = s.copyFilmsTx(ctx, tx, filmCopies{
		actorID: userID, workspaceID: dest.workspaceID, topicID: dest.topicID, sources: films.copies, links: films.links,
	}); err != nil {
		return "", MaterialCopied{}, err
	}
	for _, clone := range append(clones, root) {
		if err := linkContentFilmsTx(ctx, tx, clone.newID, userID, clone.content); err != nil {
			return "", MaterialCopied{}, err
		}
	}
	// A workspace note shares the source's index when it reads the same,
	// otherwise it starts dirty and the scheduler indexes it.
	if src.Kind == "note" && dest.workspaceID != "" {
		indexed := map[string]bool{}
		if src.WorkspaceID != "" {
			sourceItems, copyItems := map[string]string{}, map[string]string{}
			for _, clone := range clones {
				sourceItems[clone.src.ID], copyItems[clone.newID] = clone.src.Content, clone.content
			}
			same, err := sameIndexText(src.Content, sourceItems, root.content, copyItems)
			if err != nil {
				return "", MaterialCopied{}, err
			}
			if same {
				if indexed, err = cloneRetrievalIndex(ctx, tx, src.WorkspaceID, dest.workspaceID,
					nil, map[string]string{src.ID: root.newID}); err != nil {
					return "", MaterialCopied{}, err
				}
			}
		}
		if !indexed[root.newID] {
			if _, err := tx.Exec(ctx, `UPDATE materials SET index_dirty_at=now() WHERE id=$1`, root.newID); err != nil {
				return "", MaterialCopied{}, err
			}
		}
	}
	if err := tx.Commit(ctx); err != nil {
		return "", MaterialCopied{}, err
	}
	return root.newID, copied, nil
}

// lockCloneAccountsTx follows the normal ordered account lock discipline over
// the source owner, the actor and the accounts that pay for the copy, and
// refuses any of them that is locked (deleted, deletion pending, suspended):
// callers map a locked owner to not found (HideOtherAccountLock).
func lockCloneAccountsTx(
	ctx context.Context,
	tx pgx.Tx,
	sourceOwnerID, actorUserID string,
	payerIDs ...string,
) error {
	ids := []string{sourceOwnerID}
	for _, id := range append([]string{actorUserID}, payerIDs...) {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	rows, err := tx.Query(ctx, `SELECT id, deleted_at, deletion_requested_at,
			suspended_at, suspended_reason
		FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	seen := 0
	for rows.Next() {
		var id string
		var deletedAt, deletionRequestedAt, suspendedAt *time.Time
		var reason *string
		if err := rows.Scan(
			&id, &deletedAt, &deletionRequestedAt, &suspendedAt, &reason,
		); err != nil {
			return err
		}
		seen++
		state := AccountActive
		switch {
		case deletedAt != nil:
			state = AccountDeleted
		case deletionRequestedAt != nil:
			state = AccountDeletionPending
		case suspendedAt != nil:
			state = AccountSuspended
		}
		if state == AccountActive {
			continue
		}
		locked := &AccountLockedError{UserID: id, State: state}
		if reason != nil {
			locked.Reason = *reason
		}
		return locked
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if seen != len(ids) {
		return ErrNotFound
	}
	return nil
}

/* ---------------------------------------------------------------- flashcardSet patch */

// FlashcardSetPatch carries the mutable flashcardSet fields (the flashcardSet is a flashcards material).
type FlashcardSetPatch struct {
	Name       *string
	Color      *UserColor
	Cover      *cover.Cover
	ClearCover bool
	UpdatedBy  string
}

// UpdateFlashcardSet changes relational metadata only. Flashcard content and
// standalone sharing use separate paths so a successful Yjs command can never
// be followed by a failed SQL-only field in the same request.
func (s *Store) UpdateFlashcardSet(ctx context.Context, id string, p FlashcardSetPatch) (FlashcardSet, error) {
	mt, err := s.GetMaterial(ctx, id)
	if err != nil {
		return FlashcardSet{}, err
	}
	if mt.Kind != "flashcards" {
		return FlashcardSet{}, ErrNotFound
	}
	title, color := mt.Title, mt.Color
	if p.Name != nil && *p.Name != mt.Title {
		title = *p.Name
	}
	if p.Color != nil {
		color = *p.Color
	}
	materialPatch := MaterialPatch{Cover: p.Cover, ClearCover: p.ClearCover, UpdatedBy: p.UpdatedBy}
	if p.Name != nil && *p.Name != mt.Title {
		materialPatch.Title = &title
	}
	if p.Color != nil {
		materialPatch.Color = &color
	}
	if _, err := s.UpdateMaterial(ctx, id, materialPatch); err != nil {
		return FlashcardSet{}, err
	}
	return s.GetFlashcardSet(ctx, id)
}

// A cloned file carries its source file's published caption references. Hash
// discovery uses a separate live-visibility check in the caption resolver.
func cloneImageCaptionAssociations(ctx context.Context, tx pgx.Tx, oldID, newID string) error {
	_, err := tx.Exec(ctx, `INSERT INTO image_caption_associations(id,file_id,image_sha256,caption_blob_path,size_bytes) SELECT 'ica_'||substr(md5(random()::text||clock_timestamp()::text||id),1,24),$2,image_sha256,caption_blob_path,size_bytes FROM image_caption_associations WHERE published AND file_id=$1`, oldID, newID)
	return err
}
