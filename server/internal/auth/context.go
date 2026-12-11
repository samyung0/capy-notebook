package auth

import (
	"context"

	"github.com/samyung0/capy-notebook/server/internal/obs"
)

type ctxKey int

const (
	userIDKey ctxKey = iota
	dispatchedUserKey
)

// WithUserID attaches the authenticated user id to ctx. It also records the id
// for observability, so every log line emitted downstream of authentication
// names the actor without each call site having to pass it along.
func WithUserID(ctx context.Context, userID string) context.Context {
	ctx = obs.WithUser(ctx, userID)
	return context.WithValue(ctx, userIDKey, userID)
}

// UserID returns the authenticated user id, or "" if absent.
func UserID(ctx context.Context) string {
	v, _ := ctx.Value(userIDKey).(string)
	return v
}

// WithDispatchedUser marks ctx for an in-process request the MCP chain sends
// through the app router as userID, after its own token, account and
// connection checks; the session middleware then takes userID without a
// token. A context value, so no request from the network can carry it.
func WithDispatchedUser(ctx context.Context, userID string) context.Context {
	return context.WithValue(ctx, dispatchedUserKey, userID)
}

func dispatchedUser(ctx context.Context) string {
	v, _ := ctx.Value(dispatchedUserKey).(string)
	return v
}

// Dispatched reports whether ctx is an in-process request from the MCP chain,
// for a route only its tools call.
func Dispatched(ctx context.Context) bool {
	return dispatchedUser(ctx) != ""
}
