package mcpserver

import (
	"context"
	"encoding/json"
	"strconv"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type listNotificationsIn struct {
	Limit  int    `json:"limit,omitempty"`
	Cursor string `json:"cursor,omitempty"`
}

type listNotificationsOut struct {
	UnreadCount   int            `json:"unread_count"`
	Notifications []notification `json:"notifications"`
	NextCursor    string         `json:"next_cursor,omitempty" jsonschema:"Pass as cursor for older notifications"`
}

type notification struct {
	ID            string    `json:"id"`
	Kind          string    `json:"kind"`
	At            time.Time `json:"at"`
	Read          bool      `json:"read"`
	WorkspaceName string    `json:"workspace_name,omitempty"`
	Href          string    `json:"href,omitempty" jsonschema:"The app path it opens"`
	Data          any       `json:"data" jsonschema:"What the notification is about, by kind"`
}

// listNotifications reads GET /api/notifications and its unread count (§5,
// D26). Nothing is marked read.
func (t *tools) listNotifications(ctx context.Context, c *call, in listNotificationsIn) (listNotificationsOut, error) {
	out := listNotificationsOut{Notifications: []notification{}}
	query := map[string][]string{}
	if in.Limit > 0 {
		query["limit"] = []string{strconv.Itoa(in.Limit)}
	}
	if in.Cursor != "" {
		query["before"] = []string{in.Cursor}
	}
	var page apimodel.NotificationPage
	if err := t.get(ctx, c, "/api/notifications", query, &page); err != nil {
		return out, err
	}
	var unread struct {
		Count int `json:"count"`
	}
	if err := t.get(ctx, c, "/api/notifications/unread-count", nil, &unread); err != nil {
		return out, err
	}
	out.UnreadCount, out.NextCursor = unread.Count, page.Next
	for _, n := range page.Items {
		var data any
		if len(n.Data) > 0 {
			if err := json.Unmarshal(n.Data, &data); err != nil {
				return out, err
			}
		}
		out.Notifications = append(out.Notifications, notification{ID: n.ID, Kind: string(n.Kind), At: n.At,
			Read: n.ReadAt != nil, WorkspaceName: n.WorkspaceName, Href: n.Href, Data: data})
	}
	return out, nil
}

type getAccountIn struct {
	Cursor string `json:"cursor,omitempty"`
}

type getAccountOut struct {
	Account     account      `json:"account"`
	UsageByArea []usageArea  `json:"usage_by_area" jsonschema:"This period's AI credits by product area (surface)"`
	UsageEvents []usageEvent `json:"usage_events" jsonschema:"The metered uses behind it, newest first"`
	NextCursor  string       `json:"next_cursor,omitempty" jsonschema:"Pass as cursor for older usage events"`
}

type account struct {
	UserID             string     `json:"user_id"`
	Name               string     `json:"name"`
	Email              string     `json:"email"`
	Plan               string     `json:"plan" jsonschema:"free, pro or internal"`
	SubscriptionStatus string     `json:"subscription_status"`
	State              string     `json:"state" jsonschema:"The account's state, such as active, or over_quota_grace and over_quota_frozen past the storage limit"`
	StorageUsedBytes   int64      `json:"storage_used_bytes"`
	StorageLimitBytes  int64      `json:"storage_limit_bytes"`
	StorageUsage       string     `json:"storage_usage" jsonschema:"ok, near_limit or full"`
	GraceEndsAt        *time.Time `json:"grace_ends_at,omitempty" jsonschema:"When an account over its storage limit becomes frozen"`
	// The AI credits, as GET /api/billing and the Billing page have them.
	CreditsUsedMicros      int64     `json:"credits_used_micros" jsonschema:"This period's AI credits used, in millionths"`
	CreditsLimitMicros     int64     `json:"credits_limit_micros" jsonschema:"The plan's monthly AI credits, in millionths"`
	CreditsPurchasedMicros int64     `json:"credits_purchased_micros" jsonschema:"Purchased credits, spent after the monthly ones and never expiring, in millionths; negative while credits are owed"`
	CreditsPeriodStart     time.Time `json:"credits_period_start" jsonschema:"When this credit period began; the monthly credits renew a month on"`
}

type usageArea struct {
	Surface      string `json:"surface" jsonschema:"chat, generate, quiz, editor, ingest, mcp or system"`
	Events       int64  `json:"events"`
	CreditMicros int64  `json:"credit_micros" jsonschema:"Credits in millionths"`
}

type usageEvent struct {
	At           time.Time `json:"at"`
	Kind         string    `json:"kind" jsonschema:"llm, embedding, rerank, audio, web_search, parse or email"`
	Surface      string    `json:"surface"`
	Model        string    `json:"model,omitempty"`
	InputTokens  int64     `json:"input_tokens,omitempty"`
	OutputTokens int64     `json:"output_tokens,omitempty"`
	Units        int64     `json:"units,omitempty"`
	Unit         string    `json:"unit,omitempty"`
	CreditMicros int64     `json:"credit_micros"`
}

// getAccount reads GET /api/me, /api/billing (its credits only), /api/usage
// and /api/usage/events (§5, D26). Changes stay in the app (D7).
func (t *tools) getAccount(ctx context.Context, c *call, in getAccountIn) (getAccountOut, error) {
	out := getAccountOut{UsageByArea: []usageArea{}, UsageEvents: []usageEvent{}}
	var me apimodel.User
	if err := t.get(ctx, c, "/api/me", nil, &me); err != nil {
		return out, err
	}
	var billing store.BillingInfo
	if err := t.get(ctx, c, "/api/billing", nil, &billing); err != nil {
		return out, err
	}
	var usage apimodel.UsageReport
	if err := t.get(ctx, c, "/api/usage", nil, &usage); err != nil {
		return out, err
	}
	query := map[string][]string{}
	if in.Cursor != "" {
		query["before"] = []string{in.Cursor}
	}
	var events apimodel.UsageEventPage
	if err := t.get(ctx, c, "/api/usage/events", query, &events); err != nil {
		return out, err
	}
	a := me.Account
	out.Account = account{
		UserID: me.ID, Name: me.Name, Email: me.Email, Plan: string(me.PlanTier),
		SubscriptionStatus: string(me.SubscriptionStatus), State: string(a.State),
		StorageUsedBytes: a.StorageUsedBytes, StorageLimitBytes: a.StorageLimitBytes,
		StorageUsage: string(a.StorageUsage), GraceEndsAt: a.GraceEndsAt,
		CreditsUsedMicros: billing.CreditsUsedMicros, CreditsLimitMicros: billing.CreditsLimitMicros,
		CreditsPurchasedMicros: billing.CreditsPurchasedMicros, CreditsPeriodStart: billing.CreditsPeriodStart,
	}
	for _, b := range usage.BySurface {
		out.UsageByArea = append(out.UsageByArea, usageArea{Surface: b.Key, Events: b.Events, CreditMicros: b.CreditMicros})
	}
	for _, e := range events.Items {
		model := e.ModelSlug
		if e.ProviderSlug != "" && model != "" {
			model = e.ProviderSlug + "/" + model
		}
		out.UsageEvents = append(out.UsageEvents, usageEvent{At: e.CreatedAt, Kind: e.Kind, Surface: e.Surface,
			Model: model, InputTokens: e.InputTokens, OutputTokens: e.OutputTokens, Units: e.Units, Unit: e.Unit,
			CreditMicros: e.CreditMicros})
	}
	out.NextCursor = events.Next
	return out, nil
}
