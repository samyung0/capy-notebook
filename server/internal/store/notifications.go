package store

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	defaultNotificationLimit = 50
	maxNotificationLimit     = 100
)

type NotificationPage struct {
	Items []Notification `json:"items" nullable:"false"`
	Next  string         `json:"next,omitempty"`
}

type NotificationRemoval struct {
	UserID string
	ID     string
}

type notificationCursor struct {
	At time.Time `json:"at"`
	ID string    `json:"id"`
}

func encodeNotificationCursor(at time.Time, id string) string {
	raw, err := json.Marshal(notificationCursor{At: at.UTC(), ID: id})
	if err != nil {
		return ""
	}
	return base64.RawURLEncoding.EncodeToString(raw)
}

func decodeNotificationCursor(value string) (notificationCursor, error) {
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return notificationCursor{}, fmt.Errorf("invalid notification cursor")
	}
	var cursor notificationCursor
	if err := json.Unmarshal(raw, &cursor); err != nil || cursor.ID == "" || cursor.At.IsZero() {
		return notificationCursor{}, fmt.Errorf("invalid notification cursor")
	}
	return cursor, nil
}

func nullableString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

type NotificationParams struct {
	UserID            string
	Kind              NotificationKind
	Data              json.RawMessage
	Href              string
	WorkspaceID       string
	WorkspaceInviteID string
	At                time.Time
}

// notificationWindow is how far back the list and the unread count reach.
const notificationWindow = `n.at > now() - interval '30 days'`

// notificationWorkspaceSQL is a notice's live workspace column, blank once
// the recipient can no longer reach the workspace (Sam 2026-10-19). A pending
// invite keeps it: it is how the invitee learns which workspace it is.
func notificationWorkspaceSQL(column string) string {
	return `CASE WHEN n.workspace_invite_id IS NULL AND ` + lostAccessSQL("n.workspace_id", "$1") + ` THEN '' ELSE COALESCE(` + column + `,'') END`
}

// ListNotifications returns the newest notifications of the last 30 days first. The cursor is an
// opaque encoding of the complete (at,id) ordering tuple, so rows sharing a
// timestamp cannot be skipped or repeated when new notifications arrive.
func (s *Store) ListNotifications(ctx context.Context, userID string, limit int, before string) (NotificationPage, error) {
	if limit <= 0 {
		limit = defaultNotificationLimit
	}
	if limit > maxNotificationLimit {
		limit = maxNotificationLimit
	}

	var cursorAt any
	cursorID := ""
	if before != "" {
		cursor, err := decodeNotificationCursor(before)
		if err != nil {
			return NotificationPage{}, err
		}
		cursorAt = cursor.At
		cursorID = cursor.ID
	}

	rows, err := s.pool.Query(ctx, `SELECT n.id, n.kind, n.data, COALESCE(n.href,''),
			n.at, n.read_at, COALESCE(n.workspace_id,''), COALESCE(n.workspace_invite_id,''),
			`+notificationWorkspaceSQL("w.name")+`, `+notificationWorkspaceSQL("w.icon_id")+`, `+notificationWorkspaceSQL("w.icon_asset_id")+`,
			COALESCE('/icons/' || NULLIF(m.avatar_icon_id,'') || '.svg', m.avatar_url,'')
		FROM notifications n
		LEFT JOIN workspaces w ON w.id=n.workspace_id
		LEFT JOIN users m ON m.id=n.data->>'memberId'
		WHERE n.user_id=$1 AND `+notificationWindow+`
			AND ($2::timestamptz IS NULL OR (n.at,n.id) < ($2::timestamptz,$3::text))
			AND (
				n.workspace_invite_id IS NULL
				OR EXISTS (
					SELECT 1 FROM workspace_invites wi
					WHERE wi.id=n.workspace_invite_id
						AND wi.accepted_at IS NULL
						AND wi.revoked_at IS NULL
						AND wi.expires_at>now()
				)
			)
		ORDER BY n.at DESC, n.id DESC
		LIMIT $4`, userID, cursorAt, cursorID, limit+1)
	if err != nil {
		return NotificationPage{}, err
	}
	defer rows.Close()

	out := make([]Notification, 0, limit)
	for rows.Next() {
		var n Notification
		if err := rows.Scan(
			&n.ID,
			&n.Kind,
			&n.Data,
			&n.Href,
			&n.At,
			&n.ReadAt,
			&n.WorkspaceID,
			&n.WorkspaceInviteID,
			&n.WorkspaceName,
			&n.WorkspaceIconID,
			&n.WorkspaceIconAsset,
			&n.MemberAvatarURL,
		); err != nil {
			return NotificationPage{}, err
		}
		n.UserID = userID
		out = append(out, n)
	}
	if err := rows.Err(); err != nil {
		return NotificationPage{}, err
	}
	page := NotificationPage{Items: out}
	if len(out) > limit {
		page.Items = out[:limit]
		last := page.Items[len(page.Items)-1]
		page.Next = encodeNotificationCursor(last.At, last.ID)
	}
	return page, nil
}

// Notifications is retained as the compatibility helper used by store callers
// that do not need cursor pagination.
func (s *Store) Notifications(ctx context.Context, userID string) ([]Notification, error) {
	page, err := s.ListNotifications(ctx, userID, maxNotificationLimit, "")
	return page.Items, err
}

func (s *Store) UnreadNotificationCount(ctx context.Context, userID string) (int, error) {
	var count int
	err := s.pool.QueryRow(ctx, `SELECT count(*)
		FROM notifications n
		WHERE n.user_id=$1 AND n.read_at IS NULL AND `+notificationWindow+`
			AND (
				n.workspace_invite_id IS NULL
				OR EXISTS (
					SELECT 1 FROM workspace_invites wi
					WHERE wi.id=n.workspace_invite_id
						AND wi.accepted_at IS NULL
						AND wi.revoked_at IS NULL
						AND wi.expires_at>now()
				)
			)`, userID).Scan(&count)
	return count, err
}

// MarkNotificationRead reports whether this call marked it. Re-reading one's
// own read notification is a no-op; an id that is not the caller's answers
// ErrNotFound (human error-handling, 2026-10-21).
func (s *Store) MarkNotificationRead(ctx context.Context, userID, notificationID string) (bool, error) {
	var id string
	err := s.pool.QueryRow(ctx, `UPDATE notifications
		SET read_at=COALESCE(read_at, now())
		WHERE id=$1 AND user_id=$2 AND read_at IS NULL
		RETURNING id`, notificationID, userID).Scan(&id)
	if !isNoRows(err) {
		return err == nil, err
	}
	var own bool
	if err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM notifications WHERE id=$1 AND user_id=$2)`,
		notificationID, userID).Scan(&own); err != nil {
		return false, err
	}
	if !own {
		return false, ErrNotFound
	}
	return false, nil
}

func (s *Store) MarkAllNotificationsRead(ctx context.Context, userID string) ([]string, error) {
	rows, err := s.pool.Query(ctx, `UPDATE notifications
		SET read_at=now()
		WHERE user_id=$1 AND read_at IS NULL
		RETURNING id`, userID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// MarkNotificationsRead is the legacy bulk-mark helper.
func (s *Store) MarkNotificationsRead(ctx context.Context, userID string) error {
	_, err := s.MarkAllNotificationsRead(ctx, userID)
	return err
}

func CreateNotificationTx(ctx context.Context, tx pgx.Tx, params NotificationParams) (Notification, error) {
	data := params.Data
	if len(data) == 0 {
		data = json.RawMessage(`{}`)
	}
	at := params.At
	if at.IsZero() {
		at = time.Now().UTC()
	}

	var n Notification
	err := tx.QueryRow(ctx, `INSERT INTO notifications
			(id, user_id, kind, data, href, workspace_id, workspace_invite_id, at)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
		RETURNING id, kind, data, COALESCE(href,''), at, read_at,
			COALESCE(workspace_id,''), COALESCE(workspace_invite_id,'')`,
		uid("ntf"),
		params.UserID,
		params.Kind,
		data,
		nullableString(params.Href),
		nullableString(params.WorkspaceID),
		nullableString(params.WorkspaceInviteID),
		at,
	).Scan(
		&n.ID,
		&n.Kind,
		&n.Data,
		&n.Href,
		&n.At,
		&n.ReadAt,
		&n.WorkspaceID,
		&n.WorkspaceInviteID,
	)
	n.UserID = params.UserID
	return n, err
}

func (s *Store) GetNotificationPrefs(ctx context.Context, userID string) (NotificationPrefs, error) {
	var prefs NotificationPrefs
	err := s.pool.QueryRow(ctx, `SELECT
			COALESCE(email_workspace_invite, true),
			COALESCE(email_billing, true)
		FROM notification_prefs
		WHERE user_id=$1`, userID).Scan(
		&prefs.EmailWorkspaceInvite,
		&prefs.EmailBilling,
	)
	if isNoRows(err) {
		return NotificationPrefs{
			EmailWorkspaceInvite: true,
			EmailBilling:         true,
		}, nil
	}
	return prefs, err
}

func (s *Store) SetNotificationPrefs(ctx context.Context, userID string, prefs NotificationPrefs) (NotificationPrefs, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return NotificationPrefs{}, err
	}
	defer tx.Rollback(ctx)
	if err := s.lockAccountSessionsTx(ctx, tx, userID); err != nil {
		return NotificationPrefs{}, err
	}
	_, err = tx.Exec(ctx, `INSERT INTO notification_prefs
			(user_id, email_workspace_invite, email_billing, updated_at)
		VALUES ($1,$2,$3,now())
		ON CONFLICT (user_id) DO UPDATE SET
			email_workspace_invite=EXCLUDED.email_workspace_invite,
			email_billing=EXCLUDED.email_billing,
			updated_at=now()`,
		userID, prefs.EmailWorkspaceInvite, prefs.EmailBilling)
	if err != nil {
		return NotificationPrefs{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return NotificationPrefs{}, err
	}
	return prefs, nil
}

// DisableNotificationCategory changes exactly one category. Keeping this
// update atomic avoids a concurrent unsubscribe for another category being
// overwritten by a stale read-modify-write of the full preference row.
func (s *Store) DisableNotificationCategory(ctx context.Context, userID, category string) error {
	var column string
	switch category {
	case "workspace_invite":
		column = "email_workspace_invite"
	case "billing":
		column = "email_billing"
	default:
		return fmt.Errorf("invalid notification category %q", category)
	}
	// The INSERT values already disable the target category. ON CONFLICT only
	// runs when the row exists, so a successful first insert must not leave the
	// category enabled — that is what makes concurrent unsubscribes atomic.
	invite := category != "workspace_invite"
	billing := category != "billing"
	_, err := s.pool.Exec(ctx, `INSERT INTO notification_prefs
			(user_id, email_workspace_invite, email_billing, updated_at)
		VALUES ($1, $2, $3, now())
		ON CONFLICT (user_id) DO UPDATE SET `+column+`=false, updated_at=now()`,
		userID, invite, billing)
	return err
}

func notificationEmailEnabled(ctx context.Context, tx pgx.Tx, userID, category string) (bool, error) {
	// Lifecycle mail (deletion, purge) is non-optional — the account is ending
	// and the user must be told even if they muted billing reminders.
	if category == "lifecycle" {
		return true, nil
	}
	var enabled bool
	err := tx.QueryRow(ctx, `SELECT CASE
			WHEN $2='workspace_invite' THEN COALESCE(email_workspace_invite, true)
			WHEN $2='billing' THEN COALESCE(email_billing, true)
			ELSE true
		END
		FROM users u
		LEFT JOIN notification_prefs p ON p.user_id=u.id
		WHERE u.id=$1`, userID, category).Scan(&enabled)
	return enabled, err
}

// NotifyPendingEditsTooLarge tells the workspace owner that these files'
// pending edits no longer fit the AI context: once per file until it is
// processed (publication advances indexed_checkpoint, re-arming the notice).
func (s *Store) NotifyPendingEditsTooLarge(ctx context.Context, workspaceID string, fileIDs []string) ([]Notification, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `UPDATE source_documents d
		SET overflow_notified_checkpoint=d.indexed_checkpoint
		FROM files f JOIN workspaces w ON w.id=f.workspace_id
		WHERE d.file_id=f.id AND f.workspace_id=$1 AND f.id=ANY($2)
		  AND d.net_tokens>0
		  AND d.overflow_notified_checkpoint IS DISTINCT FROM d.indexed_checkpoint
		RETURNING f.id, f.name, w.user_id`, workspaceID, fileIDs)
	if err != nil {
		return nil, err
	}
	var params []NotificationParams
	for rows.Next() {
		var fileID, name, ownerID string
		if err := rows.Scan(&fileID, &name, &ownerID); err != nil {
			rows.Close()
			return nil, err
		}
		data, _ := json.Marshal(map[string]string{"code": "pending_edits_too_large", "fileId": fileID, "fileName": name})
		params = append(params, NotificationParams{
			UserID: ownerID, Kind: NotifSystem, Data: data, WorkspaceID: workspaceID,
			Href: "/workspaces/" + workspaceID + "?file=" + fileID,
		})
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	created := make([]Notification, 0, len(params))
	for _, p := range params {
		n, err := CreateNotificationTx(ctx, tx, p)
		if err != nil {
			return nil, err
		}
		created = append(created, n)
	}
	return created, tx.Commit(ctx)
}
