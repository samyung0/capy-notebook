package httpapi

import (
	"context"
	"errors"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	clerkuser "github.com/clerk/clerk-sdk-go/v2/user"
	"github.com/danielgtaylor/huma/v2"
	"github.com/stripe/stripe-go/v82"

	"github.com/samyung0/capy-notebook/server/internal/billing"
	"github.com/samyung0/capy-notebook/server/internal/cover"
	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/integrations"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type meOutput struct {
	Body apimodel.User
}
type searchInput struct {
	Q string `query:"q" maxLength:"200"`
}
type searchOutput struct {
	Body []apimodel.SearchResult `nullable:"false"`
}
type notificationsOutput struct {
	Body apimodel.NotificationPage
}
type notificationsInput struct {
	Limit  int    `query:"limit" default:"50" minimum:"1" maximum:"100"`
	Before string `query:"before"`
}
type notificationIDInput struct {
	ID string `path:"id"`
}
type notificationCountOutput struct {
	Body struct {
		Count int `json:"count"`
	}
}
type notificationPrefsOutput struct {
	Body apimodel.NotificationPrefs
}
type notificationPrefsInput struct {
	Body apimodel.NotificationPrefs
}
type updateMeInput struct {
	Body apimodel.UpdateMeReq
}
type chatPrefsInput struct {
	Body apimodel.SetChatPrefsReq
}

type localeInput struct {
	Body struct {
		Locale string `json:"locale" enum:"en,zh"`
	}
}
type billingOutput struct {
	Body apimodel.BillingInfo
}
type usageOutput struct {
	Body apimodel.UsageReport
}
type usageEventsInput struct {
	Sort   string `query:"sort" enum:"date,model,tokens,credits" default:"date"`
	Dir    string `query:"dir" enum:"asc,desc" default:"desc"`
	Limit  int    `query:"limit" default:"20" minimum:"1" maximum:"20"`
	Before string `query:"before" doc:"The previous page's next, from the same sort"`
}
type usageEventsOutput struct {
	Body apimodel.UsageEventPage
}
type invoicesOutput struct {
	Body apimodel.InvoiceList
}
type ingestSlotsOutput struct {
	Body apimodel.IngestSlots
}
type billingCheckoutInput struct {
	Body apimodel.BillingCheckoutReq
}
type topUpInput struct {
	Body apimodel.TopUpReq
}
type autoReloadInput struct {
	Body apimodel.AutoReloadReq
}
type spendingLimitInput struct {
	Body apimodel.SpendingLimitReq
}
type urlOutput struct {
	Body apimodel.URLResp
}
type autoReloadOutput struct {
	Body apimodel.AutoReloadResp
}
type integrationsOutput struct {
	Body apimodel.IntegrationsStatus
}
type accessTokenOutput struct {
	Body apimodel.AccessTokenResp
}
type microsoftDriveOutput struct {
	Body apimodel.MicrosoftDriveHost
}
type providerInput struct {
	Provider string `path:"provider"`
}
type exploreInput struct {
	Kind   string `query:"kind" enum:"all,workspace,bank,quiz,flashcards" required:"true" doc:"all lists every kind together"`
	Q      string `query:"q" maxLength:"200" doc:"Words the name holds, typos tolerated as the account search does: a workspace's name or tags, a bank's name, a quiz's or flashcard set's title"`
	Sort   string `query:"sort" enum:"newest,updated,name,match" default:"newest" doc:"newest: created, newest first; updated: last changed, newest first; name: A–Z; match: best match first, with q only"`
	Author string `query:"author" maxLength:"64" doc:"Only this account's items"`
	Limit  int    `query:"limit" minimum:"1" maximum:"50" default:"50"`
	Cursor string `query:"cursor" doc:"Opaque cursor from the previous page"`
}
type exploreOutput struct {
	Body store.ExplorePage
}

func (a *api) registerAccount(api huma.API) {
	const tag = "Account"
	reg(api, http.MethodGet, "/api/me", "getMe", tag, "Current user", http.StatusOK, a.getMe)
	reg(api, http.MethodGet, "/api/me/ingest-slots", "getIngestSlots", tag, "Actor ingest slot remaining", http.StatusOK, a.getIngestSlots)
	reg(api, http.MethodPatch, "/api/me", "updateMe", tag, "Update profile", http.StatusOK, a.updateMe)
	reg(api, http.MethodPatch, "/api/me/locale", "setLocale", tag, "Set account locale", http.StatusNoContent, a.setLocale)
	reg(api, http.MethodPatch, "/api/me/chat", "setChatPrefs", tag, "Set the chat settings", http.StatusNoContent, a.setChatPrefs)
	reg(api, http.MethodPut, "/api/me/customization", "setCustomization", tag, "Sync the app's look to the account", http.StatusNoContent, a.setCustomization)
	reg(api, http.MethodGet, "/api/search", "search", tag, "Global search", http.StatusOK, a.searchAll)
	reg(api, http.MethodGet, "/api/notifications", "listNotifications", tag, "List notifications", http.StatusOK, a.listNotifications)
	reg(api, http.MethodGet, "/api/notifications/unread-count", "getUnreadNotificationCount", tag, "Unread notification count", http.StatusOK, a.getUnreadNotificationCount)
	reg(api, http.MethodPost, "/api/notifications/{id}/read", "readNotification", tag, "Mark one notification read", http.StatusNoContent, a.readNotification)
	reg(api, http.MethodPost, "/api/notifications/read", "readNotifications", tag, "Mark notifications read", http.StatusNoContent, a.readNotifications)
	reg(api, http.MethodGet, "/api/notification-prefs", "getNotificationPrefs", tag, "Get notification preferences", http.StatusOK, a.getNotificationPrefs)
	reg(api, http.MethodPatch, "/api/notification-prefs", "setNotificationPrefs", tag, "Set notification preferences", http.StatusOK, a.setNotificationPrefs)
}

func (a *api) registerExplore(api huma.API) {
	const tag = "Explore"
	reg(api, http.MethodGet, "/api/explore", "explore", tag,
		"Public workspaces, question banks, quizzes and flashcard sets, one kind or all, a page at a time; with q, the hits of each kind", http.StatusOK, a.explore)
}

func (a *api) registerBillingIntegrations(api huma.API) {
	const tag = "Billing & integrations"
	reg(api, http.MethodGet, "/api/billing", "getBilling", tag, "Billing info", http.StatusOK, a.getBilling)
	reg(api, http.MethodGet, "/api/usage", "getUsage", tag, "Current-period AI usage", http.StatusOK, a.getUsage)
	reg(api, http.MethodGet, "/api/usage/events", "listUsageEvents", tag, "Usage events, sorted, newest first by default", http.StatusOK, a.listUsageEvents)
	reg(api, http.MethodGet, "/api/billing/invoices", "listInvoices", tag, "Stripe invoices", http.StatusOK, a.listInvoices)
	reg(api, http.MethodPost, "/api/billing/checkout", "billingCheckout", tag, "Start checkout", http.StatusOK, a.billingCheckout)
	reg(api, http.MethodPost, "/api/billing/portal", "billingPortal", tag, "Open billing portal", http.StatusOK, a.billingPortal)
	reg(api, http.MethodPost, "/api/billing/portal/cancel-subscription", "billingPortalCancel", tag, "Open the billing portal on its cancel screen", http.StatusOK, a.billingPortalCancel)
	reg(api, http.MethodPost, "/api/billing/top-up", "billingTopUp", tag, "Start a credit top-up checkout", http.StatusOK, a.billingTopUp)
	reg(api, http.MethodPost, "/api/billing/payment-method", "billingPaymentMethod", tag, "Start a checkout that saves the auto-reload card", http.StatusOK, a.billingPaymentMethod)
	reg(api, http.MethodPut, "/api/billing/auto-reload", "setAutoReload", tag, "Save auto-reload", http.StatusOK, a.setAutoReload)
	reg(api, http.MethodPost, "/api/billing/auto-reload/cancel-retry", "cancelReloadRetry", tag, "Stop Stripe retrying failed reloads", http.StatusNoContent, a.cancelReloadRetry)
	reg(api, http.MethodPut, "/api/billing/spending-limit", "setSpendingLimit", tag, "Set the monthly spending limit", http.StatusNoContent, a.setSpendingLimit)
	reg(api, http.MethodGet, "/api/integrations", "getIntegrations", tag, "Integration status", http.StatusOK, a.getIntegrations)
	reg(api, http.MethodGet, "/api/integrations/microsoft/drive", "microsoftDrive", tag, "OneDrive host for File Picker", http.StatusOK, a.microsoftDrive)
	reg(api, http.MethodGet, "/api/integrations/google/picker-token", "googlePickerToken", tag, "Google picker token", http.StatusOK, a.googlePickerTokenH)
	reg(api, http.MethodDelete, "/api/integrations/{provider}", "deleteIntegration", tag, "Disconnect a provider", http.StatusNoContent, a.deleteIntegrationH)
}

func (a *api) getIngestSlots(ctx context.Context, _ *struct{}) (*ingestSlotsOutput, error) {
	slots, err := a.s.IngestSlots(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &ingestSlotsOutput{Body: slots}, nil
}

func (a *api) getMe(ctx context.Context, _ *struct{}) (*meOutput, error) {
	uid := userID(ctx)
	u, err := a.s.Me(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	account, err := a.s.AccountAccess(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	if account, err = a.s.WithStorageUsage(ctx, account); err != nil {
		return nil, hErr(err)
	}
	return &meOutput{Body: apimodel.User{
		User: u, Account: account, FilesEditable: sourceupload.FilesEditable, CollaborationURL: a.cfg.CollaborationURL,
	}}, nil
}

func (a *api) updateMe(ctx context.Context, in *updateMeInput) (*meOutput, error) {
	name := strings.TrimSpace(string(in.Body.Name))
	if name == "" {
		return nil, huma.Error422UnprocessableEntity("name is required")
	}
	var photoURL *string
	if in.Body.AvatarIconID != nil && *in.Body.AvatarIconID == "" {
		profile, err := clerkuser.Get(ctx, userID(ctx))
		if err != nil {
			return nil, huma.Error503ServiceUnavailable("Could not confirm the profile photo with Clerk; try again")
		}
		if profile == nil || !profile.HasImage || profile.ImageURL == nil || *profile.ImageURL == "" {
			return nil, huma.Error422UnprocessableEntity("Upload a profile photo before selecting it")
		}
		photoURL = profile.ImageURL
	}
	if err := a.s.SetProfile(ctx, userID(ctx), name, apimodel.Str(in.Body.AvatarIconID), photoURL); err != nil {
		return nil, hErr(err)
	}
	return a.getMe(ctx, nil)
}

func (a *api) searchAll(ctx context.Context, in *searchInput) (*searchOutput, error) {
	q := strings.TrimSpace(in.Q)
	if q == "" {
		return &searchOutput{Body: []apimodel.SearchResult{}}, nil
	}
	res, err := a.s.Search(ctx, userID(ctx), q)
	if err != nil {
		return nil, hErr(err)
	}
	icons := make([]iconLink, len(res))
	for i := range res {
		icons[i] = iconLink{res[i].IconAsset, &res[i].IconImageURL}
	}
	if err := a.signIcons(ctx, icons); err != nil {
		return nil, err
	}
	return &searchOutput{Body: res}, nil
}

func (a *api) setChatPrefs(ctx context.Context, in *chatPrefsInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	return &Empty{}, hErr(a.s.SetChatPrefs(ctx, userID(ctx), in.Body.Steps, in.Body.SendKey))
}

type customizationInput struct {
	Body store.Customization
}

// setCustomization stores the look a device synced and tells the user's open
// tabs, which refetch /api/me and adopt it. The sending tab hears it too and
// finds nothing new.
func (a *api) setCustomization(ctx context.Context, in *customizationInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	uid := userID(ctx)
	if err := a.s.SetCustomization(ctx, uid, in.Body); err != nil {
		return nil, hErr(err)
	}
	a.publishNotificationEvent(ctx, uid, notificationEvent{Type: "customization"})
	return &Empty{}, nil
}

func (a *api) setLocale(ctx context.Context, in *localeInput) (*Empty, error) {
	if err := a.s.SetLocale(ctx, userID(ctx), in.Body.Locale); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

func (a *api) listNotifications(ctx context.Context, in *notificationsInput) (*notificationsOutput, error) {
	res, err := a.s.ListNotifications(ctx, userID(ctx), in.Limit, in.Before)
	if err != nil {
		if strings.Contains(err.Error(), "invalid notification cursor") {
			return nil, huma.Error400BadRequest("invalid notification cursor")
		}
		return nil, hErr(err)
	}
	icons := make([]iconLink, len(res.Items))
	for i := range res.Items {
		n := &res.Items[i]
		icons[i] = iconLink{n.WorkspaceIconAsset, &n.WorkspaceIconImageURL}
	}
	if err := a.signIcons(ctx, icons); err != nil {
		return nil, err
	}
	return &notificationsOutput{Body: res}, nil
}

func (a *api) getUnreadNotificationCount(ctx context.Context, _ *struct{}) (*notificationCountOutput, error) {
	count, err := a.s.UnreadNotificationCount(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	out := &notificationCountOutput{}
	out.Body.Count = count
	return out, nil
}

func (a *api) readNotification(ctx context.Context, in *notificationIDInput) (*Empty, error) {
	changed, err := a.s.MarkNotificationRead(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if changed {
		a.publishNotificationEvent(ctx, userID(ctx), notificationEvent{
			Type: "read",
			IDs:  []string{in.ID},
		})
	}
	return &Empty{}, nil
}

func (a *api) readNotifications(ctx context.Context, _ *struct{}) (*Empty, error) {
	ids, err := a.s.MarkAllNotificationsRead(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	if len(ids) > 0 {
		a.publishNotificationEvent(ctx, userID(ctx), notificationEvent{
			Type: "read",
			IDs:  ids,
		})
	}
	return &Empty{}, nil
}

func (a *api) getNotificationPrefs(ctx context.Context, _ *struct{}) (*notificationPrefsOutput, error) {
	prefs, err := a.s.GetNotificationPrefs(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &notificationPrefsOutput{Body: prefs}, nil
}

func (a *api) setNotificationPrefs(ctx context.Context, in *notificationPrefsInput) (*notificationPrefsOutput, error) {
	prefs, err := a.s.SetNotificationPrefs(ctx, userID(ctx), in.Body)
	if err != nil {
		return nil, hErr(err)
	}
	return &notificationPrefsOutput{Body: prefs}, nil
}

func (a *api) explore(ctx context.Context, in *exploreInput) (*exploreOutput, error) {
	q := strings.TrimSpace(in.Q)
	if in.Sort == "match" && q == "" {
		return nil, huma.Error422UnprocessableEntity("sort by match needs q")
	}
	page, err := a.s.Explore(ctx, store.ExploreFilter{
		Kind: in.Kind, Query: q, Sort: in.Sort, Author: in.Author, Limit: in.Limit, Cursor: in.Cursor,
	})
	if err != nil {
		return nil, hErr(err)
	}
	covers := make([]*cover.Cover, len(page.Items))
	for i := range page.Items {
		covers[i] = page.Items[i].Cover
	}
	if err := a.signCovers(ctx, covers...); err != nil {
		return nil, err
	}
	return &exploreOutput{Body: page}, nil
}

func (a *api) getBilling(ctx context.Context, _ *struct{}) (*billingOutput, error) {
	info, err := a.s.GetBilling(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &billingOutput{Body: info}, nil
}

func (a *api) getUsage(ctx context.Context, _ *struct{}) (*usageOutput, error) {
	report, err := a.s.UserUsageReport(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &usageOutput{Body: report}, nil
}

func (a *api) listUsageEvents(ctx context.Context, in *usageEventsInput) (*usageEventsOutput, error) {
	page, err := a.s.ListUsageEvents(ctx, userID(ctx), store.UsageEventParams{
		Sort: in.Sort, Ascending: in.Dir == "asc", Limit: in.Limit, Before: in.Before,
	})
	if err != nil {
		return nil, hErr(err)
	}
	return &usageEventsOutput{Body: page}, nil
}

// invoiceCacheTTL is how long a customer's invoice list is served without
// asking Stripe again, unless a Stripe event for the customer drops it first.
const invoiceCacheTTL = time.Minute

// invoiceCache holds recent invoice lists by Stripe customer. It lives in the
// one API process an environment runs, so the webhook's drop reaches it.
type invoiceCache struct {
	mu      sync.Mutex
	entries map[string]cachedInvoices
}

type cachedInvoices struct {
	items []apimodel.Invoice
	until time.Time
}

func (c *invoiceCache) get(customerID string, now time.Time) ([]apimodel.Invoice, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[customerID]
	return entry.items, ok && now.Before(entry.until)
}

// drop forgets a customer's list, so the next read asks Stripe.
func (c *invoiceCache) drop(customerID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.entries, customerID)
}

func (c *invoiceCache) put(customerID string, items []apimodel.Invoice, now time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		c.entries = map[string]cachedInvoices{}
	}
	for id, entry := range c.entries {
		if !now.Before(entry.until) {
			delete(c.entries, id)
		}
	}
	c.entries[customerID] = cachedInvoices{items: items, until: now.Add(invoiceCacheTTL)}
}

// listInvoices reads Stripe at most once a minute per customer; a user who
// never checked out has no customer and so no invoices.
func (a *api) listInvoices(ctx context.Context, _ *struct{}) (*invoicesOutput, error) {
	out := &invoicesOutput{Body: apimodel.InvoiceList{Items: []apimodel.Invoice{}}}
	customerID, err := a.s.GetStripeCustomerID(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	if customerID == "" {
		return out, nil
	}
	if items, ok := a.invoices.get(customerID, time.Now()); ok {
		out.Body.Items = items
		return out, nil
	}
	invoices, err := a.stripeInvoices(customerID)
	if err != nil {
		log.Printf("list invoices: stripe lookup for %s: %v", customerID, err)
		return nil, huma.Error503ServiceUnavailable("cannot load invoices from Stripe right now; try again shortly")
	}
	out.Body.Items = invoicesFromStripe(invoices)
	a.invoices.put(customerID, out.Body.Items, time.Now())
	return out, nil
}

// stripeSessionAllowed takes one of the user's Stripe session creations
// (ratelimit StripeSession, 10 an hour) before Stripe is called.
func (a *api) stripeSessionAllowed(ctx context.Context) error {
	if ok, _, _ := a.limiter.Allow(ctx, "stripe-session:user:"+userID(ctx), a.limiter.Config().StripeSession); !ok {
		return limitError("checkout_limit", "too many billing pages were opened this hour; try again later")
	}
	return nil
}

func invoicesFromStripe(invoices []*stripe.Invoice) []apimodel.Invoice {
	out := make([]apimodel.Invoice, 0, len(invoices))
	for _, inv := range invoices {
		item := apimodel.Invoice{
			ID:        inv.ID,
			CreatedAt: time.Unix(inv.Created, 0).UTC(),
			Total:     inv.Total,
			Currency:  string(inv.Currency),
			Status:    string(inv.Status),
			URL:       inv.HostedInvoiceURL,
			Kind:      billing.InvoiceKind(inv),
		}
		if inv.NextPaymentAttempt > 0 {
			next := time.Unix(inv.NextPaymentAttempt, 0).UTC()
			item.NextAttemptAt = &next
		}
		if inv.DueDate > 0 {
			due := time.Unix(inv.DueDate, 0).UTC()
			item.DueAt = &due
		}
		out = append(out, item)
	}
	return out
}

func (a *api) checkoutEntitlementError(customerID string) error {
	if customerID == "" {
		return nil
	}
	entitlements, err := a.stripeEntitlements(customerID)
	if err != nil {
		return huma.Error503ServiceUnavailable(
			"cannot confirm subscription state with Stripe right now; try again shortly",
		)
	}
	if len(entitlements) > 0 {
		return conflictError("subscription_exists", "an active subscription already exists")
	}
	return nil
}

func (a *api) billingCheckout(ctx context.Context, in *billingCheckoutInput) (*urlOutput, error) {
	uid := userID(ctx)
	current, err := a.s.SubscriptionForUser(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	if current != nil {
		return nil, conflictError("subscription_exists", "an active subscription already exists")
	}
	u, err := a.s.Me(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	priceID := billing.PriceForTier(in.Body.PlanTier, a.cfg.StripePricePro)
	if priceID == "" {
		return nil, huma.Error503ServiceUnavailable("stripe price not configured")
	}
	// Counted before the reservation, which a refusal would otherwise strand.
	if err := a.stripeSessionAllowed(ctx); err != nil {
		return nil, err
	}
	customerID, err := a.s.GetStripeCustomerID(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.checkoutEntitlementError(customerID); err != nil {
		return nil, err
	}
	successURL := a.cfg.AppURL + "/billing?tab=subscription"
	cancelURL := a.cfg.AppURL + "/billing?tab=subscription"
	reservationID, status, err := a.s.ReserveStripeCheckout(
		ctx,
		uid,
		customerID,
		priceID,
		successURL,
		cancelURL,
	)
	var open *store.OpenCheckoutError
	if errors.As(err, &open) {
		url, settleErr := a.settleOpenCheckout(ctx, uid, priceID, open)
		if settleErr != nil {
			return nil, hErr(settleErr)
		}
		if url != "" {
			return &urlOutput{Body: apimodel.URLResp{URL: url}}, nil
		}
		reservationID, status, err = a.s.ReserveStripeCheckout(
			ctx, uid, customerID, priceID, successURL, cancelURL,
		)
		if errors.As(err, &open) {
			// Another tab opened one in between.
			err = store.ErrCheckoutStarting
		}
	}
	if err != nil {
		return nil, hErr(err)
	}
	if reservationID == "" {
		return nil, hErr(&store.AccountLockedError{
			UserID: uid,
			State:  status.State,
			Reason: status.SuspendedReason,
		})
	}
	if customerID == "" {
		customerID, err = billing.CreateCustomer(
			u.Email,
			u.Name,
			uid,
			"checkout-customer-"+reservationID,
		)
		if err != nil {
			return nil, hErr(err)
		}
	}
	session, err := a.stripeNewCheckout(
		customerID,
		priceID,
		uid,
		successURL,
		cancelURL,
		reservationID,
		"checkout-session-"+reservationID,
	)
	if err != nil {
		return nil, hErr(err)
	}
	status, err = a.s.RecordStripeCheckoutSession(
		ctx,
		reservationID,
		uid,
		customerID,
		session.ID,
	)
	if err != nil {
		// The remote session exists but could not be recorded durably. Expiring it
		// synchronously is the only safe outcome; never return an untracked URL.
		if a.stripeExpireCheckout(session.ID) == nil {
			_ = a.s.RecordStripeCheckoutSessionExpired(
				ctx, reservationID, uid, customerID, session.ID,
			)
		}
		return nil, hErr(err)
	}
	if status.State == store.AccountDeletionPending || status.State == store.AccountDeleted || status.State == store.AccountSuspended {
		return nil, hErr(&store.AccountLockedError{
			UserID: uid,
			State:  status.State,
			Reason: status.SuspendedReason,
		})
	}
	return &urlOutput{Body: apimodel.URLResp{URL: session.URL}}, nil
}

// settleOpenCheckout handles the user's earlier subscription Checkout that is
// still open locally (Epo 2026-10-21). While Stripe has it open, the same plan
// gets the same page and another plan's page is expired at Stripe; a page
// Stripe expired is recorded expired too, so a new one can start (url ""). A
// completed one means Stripe made the subscription, which its webhook records.
func (a *api) settleOpenCheckout(
	ctx context.Context,
	uid, priceID string,
	open *store.OpenCheckoutError,
) (string, error) {
	remote, err := a.stripeGetCheckout(open.SessionID)
	if err != nil {
		return "", err
	}
	switch stripe.CheckoutSessionStatus(remote.Status) {
	case stripe.CheckoutSessionStatusOpen:
		if open.PriceID == priceID && remote.URL != "" {
			return remote.URL, nil
		}
		if err := a.stripeExpireCheckout(open.SessionID); err != nil {
			return "", err
		}
		// Expiring does nothing to a session that completed after the read
		// above; that subscription exists, so no second Checkout starts.
		if remote, err = a.stripeGetCheckout(open.SessionID); err != nil {
			return "", err
		}
		if stripe.CheckoutSessionStatus(remote.Status) == stripe.CheckoutSessionStatusComplete {
			return "", store.ErrSubscriptionExists
		}
	case stripe.CheckoutSessionStatusComplete:
		return "", store.ErrSubscriptionExists
	}
	err = a.s.RecordStripeCheckoutSessionExpired(
		ctx, open.ReservationID, uid, open.CustomerID, open.SessionID,
	)
	if errors.Is(err, store.ErrConflict) {
		// The row moved on meanwhile; the next reservation reads where to.
		return "", nil
	}
	return "", err
}

// creditsCustomer returns the user's Stripe customer, creating and binding one
// for a first credit purchase.
func (a *api) creditsCustomer(ctx context.Context, uid string) (string, error) {
	status, err := a.s.AccountAccess(ctx, uid)
	if err != nil {
		return "", err
	}
	switch status.State {
	case store.AccountDeletionPending, store.AccountDeleted, store.AccountSuspended:
		return "", &store.AccountLockedError{UserID: uid, State: status.State, Reason: status.SuspendedReason}
	}
	customerID, err := a.s.GetStripeCustomerID(ctx, uid)
	if err != nil || customerID != "" {
		return customerID, err
	}
	u, err := a.s.Me(ctx, uid)
	if err != nil {
		return "", err
	}
	// Keyed by the user, so a bind that failed reuses the same customer.
	customerID, err = billing.CreateCustomer(u.Email, u.Name, uid, "credits-customer-"+uid)
	if err != nil {
		return "", err
	}
	return a.s.BindStripeCustomer(ctx, uid, customerID)
}

func (a *api) billingTopUp(ctx context.Context, in *topUpInput) (*urlOutput, error) {
	if a.cfg.StripeSecretKey == "" {
		return nil, huma.Error503ServiceUnavailable("billing is not configured")
	}
	uid := userID(ctx)
	if err := a.s.CheckTopUpLimit(ctx, uid, in.Body.AmountCents); err != nil {
		return nil, hErr(err)
	}
	customerID, err := a.creditsCustomer(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	// The webhook's billing event updates the tab once the top-up is credited.
	returnURL := a.cfg.AppURL + "/billing?tab=subscription"
	return a.creditCheckout(ctx, billing.KindTopUp, in.Body.AmountCents, func() (billing.CheckoutSession, error) {
		return a.stripeTopUpCheckout(customerID, uid, in.Body.AmountCents, returnURL, returnURL)
	})
}

// creditCheckout hands out the user's open credit Checkout of kind and
// amountCents, or opens a new one within the session count and keeps it for
// reuse.
func (a *api) creditCheckout(
	ctx context.Context, kind string, amountCents int64, open func() (billing.CheckoutSession, error),
) (*urlOutput, error) {
	uid := userID(ctx)
	// Every click takes the session bucket: a reuse reads its session's
	// status from Stripe, a new page creates one.
	if err := a.stripeSessionAllowed(ctx); err != nil {
		return nil, err
	}
	sessionID, url, err := a.s.OpenCreditCheckout(ctx, uid, kind, amountCents)
	if err != nil {
		return nil, hErr(err)
	}
	if url != "" {
		// A page completed or expired without its webhook arriving is dead.
		recorded, err := a.stripeGetCheckout(sessionID)
		if err != nil {
			return nil, hErr(err)
		}
		if recorded.Status == string(stripe.CheckoutSessionStatusOpen) {
			return &urlOutput{Body: apimodel.URLResp{URL: url}}, nil
		}
		if err := a.s.ForgetCreditCheckout(ctx, sessionID); err != nil {
			return nil, hErr(err)
		}
	}
	session, err := open()
	if err != nil {
		return nil, hErr(err)
	}
	// Unrecorded, the page still works; it is just not reused.
	if err := a.s.RecordCreditCheckout(ctx, uid, kind, amountCents, session.ID, session.URL, session.ExpiresAt); err != nil {
		obs.CaptureErr(ctx, err, map[string]string{"stage": "credit_checkout_record"})
	}
	return &urlOutput{Body: apimodel.URLResp{URL: session.URL}}, nil
}

func (a *api) billingPaymentMethod(ctx context.Context, _ *struct{}) (*urlOutput, error) {
	if a.cfg.StripeSecretKey == "" {
		return nil, huma.Error503ServiceUnavailable("billing is not configured")
	}
	uid := userID(ctx)
	customerID, err := a.creditsCustomer(ctx, uid)
	if err != nil {
		return nil, hErr(err)
	}
	returnURL := a.cfg.AppURL + "/billing?tab=subscription"
	return a.creditCheckout(ctx, billing.KindReloadMethod, 0, func() (billing.CheckoutSession, error) {
		return a.stripeMethodCheckout(customerID, uid, returnURL+"&reload=method", returnURL)
	})
}

func (a *api) setAutoReload(ctx context.Context, in *autoReloadInput) (*autoReloadOutput, error) {
	uid := userID(ctx)
	armed, err := a.s.SetAutoReload(ctx, uid, in.Body.Enabled, in.Body.AmountCents,
		in.Body.ThresholdCredits*store.MicrosPerCredit)
	if err != nil {
		return nil, hErr(err)
	}
	out := &autoReloadOutput{Body: apimodel.AutoReloadResp{Armed: armed}}
	if in.Body.Enabled {
		return out, nil
	}
	// Turning it off cancels Stripe's retries of a failed reload.
	retrying, err := a.s.RetryingReloadInvoices(ctx, uid)
	if err == nil {
		err = a.voidReloads(ctx, retrying)
	}
	if err != nil {
		return nil, hErr(err)
	}
	return out, nil
}

func (a *api) setSpendingLimit(ctx context.Context, in *spendingLimitInput) (*Empty, error) {
	if err := a.s.SetSpendingLimit(ctx, userID(ctx), in.Body.LimitCents); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

func (a *api) billingPortal(ctx context.Context, _ *struct{}) (*urlOutput, error) {
	return a.portal(ctx, "")
}

// billingPortalCancel opens the portal on the live subscription's cancel
// screen. Cancelling stops Stripe retrying its failed invoice.
func (a *api) billingPortalCancel(ctx context.Context, _ *struct{}) (*urlOutput, error) {
	subID, err := a.s.LiveSubscriptionID(ctx, userID(ctx))
	if errors.Is(err, store.ErrNotFound) {
		return nil, huma.Error409Conflict("no subscription to cancel")
	}
	if err != nil {
		return nil, hErr(err)
	}
	return a.portal(ctx, subID)
}

func (a *api) portal(ctx context.Context, cancelSubscriptionID string) (*urlOutput, error) {
	customerID, err := a.s.GetStripeCustomerID(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	if customerID == "" {
		return nil, huma.Error400BadRequest("no billing account")
	}
	if err := a.stripeSessionAllowed(ctx); err != nil {
		return nil, err
	}
	url, err := a.stripePortal(
		customerID, a.cfg.AppURL+"/billing?tab=subscription", cancelSubscriptionID,
	)
	if err != nil {
		return nil, hErr(err)
	}
	return &urlOutput{Body: apimodel.URLResp{URL: url}}, nil
}

// cancelReloadRetry voids the reloads Stripe is retrying and leaves
// auto-reload on; it stays disarmed until a top-up, a new card or a paid Pro
// invoice arms it again.
func (a *api) cancelReloadRetry(ctx context.Context, _ *struct{}) (*Empty, error) {
	uid := userID(ctx)
	retrying, err := a.wh.RetryingReloadInvoices(ctx, uid)
	if err == nil {
		err = a.voidReloadsAndPublish(ctx, uid, retrying)
	}
	return &Empty{}, hErr(err)
}

func (a *api) getIntegrations(ctx context.Context, _ *struct{}) (*integrationsOutput, error) {
	// Without a Clerk key (local dev with auth disabled) report nothing
	// connected instead of failing the whole page.
	if a.cfg.ClerkSecretKey == "" {
		return &integrationsOutput{}, nil
	}
	provs, err := integrations.ClerkConnectedProviders(ctx, userID(ctx))
	if err != nil {
		return nil, hErr(err)
	}
	return &integrationsOutput{Body: apimodel.IntegrationsStatus{
		Google:              provs[integrations.ProviderGoogle],
		GoogleDriveReadonly: provs["googleDriveReadonly"],
		Microsoft:           provs[integrations.ProviderMicrosoft],
		MicrosoftFilesRead:  provs["microsoftFilesRead"],
	}}, nil
}

func (a *api) googlePickerTokenH(ctx context.Context, _ *struct{}) (*accessTokenOutput, error) {
	tok, err := integrations.ClerkAccessToken(ctx, userID(ctx), integrations.ProviderGoogle)
	if errors.Is(err, integrations.ErrNotConnected) {
		return nil, huma.Error404NotFound("google account not connected")
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &accessTokenOutput{Body: apimodel.AccessTokenResp{AccessToken: tok}}, nil
}

func (a *api) microsoftDrive(ctx context.Context, _ *struct{}) (*microsoftDriveOutput, error) {
	tok, err := integrations.ClerkAccessToken(ctx, userID(ctx), integrations.ProviderMicrosoft)
	if errors.Is(err, integrations.ErrNotConnected) {
		return nil, huma.Error404NotFound("microsoft account not connected")
	}
	if err != nil {
		return nil, hErr(err)
	}
	drive, err := integrations.GetMicrosoftDrive(ctx, tok)
	if err != nil {
		return nil, hErr(err)
	}
	return &microsoftDriveOutput{Body: apimodel.MicrosoftDriveHost{
		ID:        drive.ID,
		DriveType: drive.DriveType,
		WebURL:    drive.WebURL,
	}}, nil
}

func (a *api) deleteIntegrationH(ctx context.Context, in *providerInput) (*Empty, error) {
	switch in.Provider {
	case integrations.ProviderGoogle, integrations.ProviderMicrosoft:
	default:
		return nil, huma.Error400BadRequest("unknown provider")
	}
	err := integrations.ClerkDisconnect(ctx, userID(ctx), in.Provider)
	if errors.Is(err, integrations.ErrNotConnected) {
		return &Empty{}, nil // already disconnected
	}
	if err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}
