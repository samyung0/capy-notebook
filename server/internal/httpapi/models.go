package httpapi

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/models"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// modelSlotsOutput also carries models.Slot into the OpenAPI spec, which Ops
// builds its slot type from (scripts/sync-slot-contracts.mjs).
type modelSlotsOutput struct {
	Body struct {
		Slots []models.Slot `json:"slots" nullable:"false"`
	}
}

type setNoteAIInput struct {
	Body struct {
		Enabled bool `json:"enabled" doc:"Note AI: ghost text in notes."`
	}
}

func (a *api) registerModels(api huma.API) {
	const tag = "Account"
	reg(api, http.MethodGet, "/api/model-slots", "listModelSlots", tag, "Known model slots", http.StatusOK, a.listModelSlots)
	reg(api, http.MethodPatch, "/api/me/note-ai", "setNoteAI", tag, "Turn note AI on or off", http.StatusNoContent, a.setNoteAI)
}

func (a *api) listModelSlots(context.Context, *struct{}) (*modelSlotsOutput, error) {
	out := &modelSlotsOutput{}
	out.Body.Slots = models.AllSlots()
	return out, nil
}

func (a *api) setNoteAI(ctx context.Context, in *setNoteAIInput) (*Empty, error) {
	if err := a.s.SetNoteAI(ctx, userID(ctx), in.Body.Enabled); err != nil {
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

type resolvedLLM struct {
	Cfg      models.Config
	Rates    store.TokenRates
	UserID   string
	Thinking string
}

func (r resolvedLLM) attach(body map[string]any) {
	body["configVersion"] = r.Cfg.Version
	body["providerSlug"] = r.Cfg.ProviderSlug
	body["modelSlug"] = r.Cfg.ModelSlug
	if r.UserID != "" {
		body["userId"] = r.UserID
	}
	if r.Thinking != "" {
		body["thinking"] = r.Thinking
	}
}

func (a *api) resolveLLM(ctx context.Context, userID, slot string) (resolvedLLM, error) {
	var out resolvedLLM
	if a.modelReg == nil {
		return out, fmt.Errorf("%w: registry not configured", store.ErrModelUnavailable)
	}
	switch slot {
	case models.SlotEditor:
		// Ghost text runs on the slot's default pin with reasoning off.
		cfg, err := a.modelReg.Default(ctx, slot)
		if err != nil {
			return out, fmt.Errorf("%w: %v", store.ErrModelUnavailable, err)
		}
		out.Cfg = cfg
		out.Rates = store.RatesFromConfig(cfg)
		out.UserID = userID
		out.Thinking = models.ThinkingInstant
		return out, nil
	case models.SlotChat:
		// Chat and Generate run on the slot's default pin at its default
		// thinking: users have no model choice (Epo 2026-12-15).
		if userID == "" {
			return out, fmt.Errorf("%w: missing user for %s", store.ErrModelUnavailable, slot)
		}
		cfg, err := a.modelReg.Default(ctx, slot)
		if err != nil {
			return out, fmt.Errorf("%w: %v", store.ErrModelUnavailable, err)
		}
		out.Cfg = cfg
		out.Rates = store.RatesFromConfig(cfg)
		out.UserID = userID
		out.Thinking, err = cfg.ResolveThinking("")
		if err != nil {
			return resolvedLLM{}, fmt.Errorf("%w: %v", store.ErrModelUnavailable, err)
		}
		return out, nil
	default:
		cfg, err := a.modelReg.Default(ctx, slot)
		if err != nil {
			return out, fmt.Errorf("%w: %v", store.ErrModelUnavailable, err)
		}
		out.Cfg = cfg
		out.Rates = store.RatesFromConfig(cfg)
		out.Thinking = cfg.DefaultThinking
		return out, nil
	}
}

func (a *api) ratesForSlot(ctx context.Context, userID, slot string) (cfg models.Config, rates store.TokenRates, err error) {
	resolved, err := a.resolveLLM(ctx, userID, slot)
	if err != nil {
		return models.Config{}, store.TokenRates{}, err
	}
	return resolved.Cfg, resolved.Rates, nil
}

func pipelineLLMError(err error) error {
	var pe *pipeline.Error
	if !errors.As(err, &pe) {
		return nil
	}
	body := pe.Decode()
	if body.Code == "provider_busy" {
		return &providerBusyError{RetryAfterSeconds: body.RetryAfterSeconds}
	}
	return nil
}

// providerBusyError is the pipeline's provider_busy answer: every attempt in
// the call's budget met a busy provider or a full per-model gate. It is
// retryable by the user, so it carries a wait rather than a generic failure.
type providerBusyError struct {
	RetryAfterSeconds int
}

func (e *providerBusyError) Error() string { return "the model is busy right now" }

// retryAfter never returns zero: a Retry-After of 0 reads as "retry now".
func (e *providerBusyError) retryAfter() int {
	if e.RetryAfterSeconds > 0 {
		return e.RetryAfterSeconds
	}
	return 5
}

func pipelineGenerateError(err error) error {
	var pe *pipeline.Error
	if !errors.As(err, &pe) {
		return nil
	}
	body := pe.Decode()
	switch body.Code {
	case "generate_empty":
		return obs.WithEventID(errGenerateEmpty, obs.ErrorEventID(err))
	case "scope_has_no_indexed_content":
		return errScopeNoIndexedContent
	case "context_too_large":
		return errContextTooLarge
	}
	return nil
}

// notifyPendingOverflow tells the workspace owner which files' pending edits no
// longer fit. Best effort and off the request path: failures are logged only.
func (a *api) notifyPendingOverflow(ctx context.Context, wsID string, fileIDs []string) {
	ctx, cancel := obs.Detach(ctx, 10*time.Second)
	go func() {
		defer cancel()
		created, err := a.s.NotifyPendingEditsTooLarge(ctx, wsID, fileIDs)
		if err != nil {
			obs.Log(ctx).Warn("pending overflow notification failed", "workspace_id", wsID, "error", err)
			return
		}
		for i := range created {
			a.publishNotificationEvent(ctx, created[i].UserID, notificationEvent{Type: "created", Notification: &created[i]})
		}
	}()
}

func errorFromEvent(code, message string) error {
	switch code {
	case "context_too_large", "source_changed", "compaction_failed", "query_too_long", "invalid_scope":
		return &chatEventError{Code: code, Message: message}
	default:
		return nil
	}
}

type chatEventError struct {
	Code              string
	Message           string
	RetryAfterSeconds int
}

func (e *chatEventError) Error() string {
	return e.Message
}

type resolvedEmbedding struct {
	Rates store.TokenRates
}

// resolveEmbedding loads the workspace's embedding pin before a spend starts.
// Chat and generate settle with these rates so a missing catalog row fails the
// request instead of labeling usage after the fact.
func (a *api) resolveEmbedding(ctx context.Context, workspaceID string) (resolvedEmbedding, error) {
	var out resolvedEmbedding
	if a.s == nil {
		return out, fmt.Errorf("%w: store not configured", store.ErrModelUnavailable)
	}
	rates, err := a.s.EmbeddingRates(ctx, workspaceID)
	if err != nil {
		return out, err
	}
	out.Rates = rates
	return out, nil
}

// Keep the public AI error classification and the underlying transport cause.
type aiServiceError struct{ cause error }

func (e *aiServiceError) Error() string        { return fmt.Sprintf("%s: %v", errAIUnavailable, e.cause) }
func (e *aiServiceError) Unwrap() error        { return e.cause }
func (e *aiServiceError) Is(target error) bool { return target == errAIUnavailable }
