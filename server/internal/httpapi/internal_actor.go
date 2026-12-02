package httpapi

import (
	"errors"
	"net/http"
	"regexp"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/mcpserver"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// mcpCaller names the MCP call an internal write route writes for, in place
// of a chat turn's assistantMessageId and toolCallId (todo-mcp.md §1, §4):
// the user's MCP connection, the call id the MCP gateway minted for the
// tools/call, the tool's MCP name, and the gateway's signature of the call
// (mcpserver.CallToken). The retrieval service forwards the actor
// /tools/call gave it.
type mcpCaller struct {
	ConnectionID string `json:"connectionId"`
	CallID       string `json:"callId"`
	Tool         string `json:"tool"`
	CallToken    string `json:"callToken"`
}

// writeActor is who an internal write route writes for, once checked live.
type writeActor struct {
	// conversationID is a chat turn's conversation; "" for an MCP call,
	// whose receipt no conversation holds.
	conversationID string
	// messageID and callID go on the receipt and seed the ids the write
	// creates: a chat turn's assistant message and tool call, or "" and the
	// MCP call's id, so what an MCP call creates derives from its call id.
	messageID, callID string
	// mcp: an MCP call's write, whose note markdown places the note's own
	// images by `asset:<id>` and holds no html-embed (Epo 2026-12-02).
	mcp bool
}

// operationID is the write's receipt id.
func (w writeActor) operationID() string { return store.ChatOperationID(w.messageID, w.callID) }

var (
	mcpCallIDPattern = regexp.MustCompile(`^mcall_[0-9a-f]{24}$`)
	mcpToolPattern   = regexp.MustCompile(`^[a-z_]{1,64}$`)
)

// writeActorGiven reports whether a request names its actor: a chat turn's
// message and tool call, or an MCP call.
func writeActorGiven(messageID, toolCallID string, mcp *mcpCaller) bool {
	return mcp != nil || (messageID != "" && toolCallID != "")
}

// bindWriteActor checks an internal write's actor live. A chat turn's
// assistant message must belong to userID's conversation in conversationWS
// ("" for their account conversation): a deleted turn is no authorization
// for a late callback. An MCP call must carry the gateway's unexpired
// signature of its call id, connection and user (mcpserver.CallToken, no
// database read), so a made-up call id, or a retry landing minutes after the
// gateway answered, writes nothing; its connection must be userID's and live
// (neither revoked nor lapsed). ok is false once a response has been
// written.
func (a *api) bindWriteActor(
	w http.ResponseWriter, r *http.Request, userID, conversationWS, messageID, toolCallID string, mcp *mcpCaller,
) (writeActor, bool) {
	if mcp == nil {
		convUser, convWS, convID, err := a.s.AssistantMessageContext(r.Context(), messageID)
		if err != nil || convUser != userID || convWS != conversationWS {
			a.fail(w, store.ErrNotFound)
			return writeActor{}, false
		}
		return writeActor{conversationID: convID, messageID: messageID, callID: toolCallID}, true
	}
	if messageID != "" || toolCallID != "" || mcp.ConnectionID == "" ||
		!mcpCallIDPattern.MatchString(mcp.CallID) || !mcpToolPattern.MatchString(mcp.Tool) {
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code": "invalid_input", "message": "mcp names a connectionId, a callId, a tool and a callToken, in place of assistantMessageId and toolCallId",
		})
		return writeActor{}, false
	}
	switch mcpserver.VerifyCallToken(a.cfg.MCP.LinkSecret, mcp.CallToken, mcp.CallID, mcp.ConnectionID, userID, time.Now()) {
	case nil:
	case mcpserver.ErrCallTokenExpired:
		writeJSON(w, http.StatusConflict, map[string]string{
			"code": "mcp_call_expired", "message": "This MCP call ran past its time, so nothing was changed.",
		})
		return writeActor{}, false
	default:
		writeJSON(w, http.StatusBadRequest, map[string]string{
			"code": "invalid_input", "message": "mcp.callToken does not sign this call",
		})
		return writeActor{}, false
	}
	owner, err := a.s.MCPConnectionUser(r.Context(), mcp.ConnectionID)
	switch {
	case errors.Is(err, store.ErrNotFound) || (err == nil && owner != userID):
		a.fail(w, store.ErrNotFound)
	case errors.Is(err, store.ErrMCPConnectionRevoked):
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code": "connection_revoked", "message": "This app's access to Capy was revoked, so nothing was changed.",
		})
	case errors.Is(err, store.ErrMCPConnectionLapsed):
		writeJSON(w, http.StatusForbidden, map[string]string{
			"code": "connection_lapsed", "message": "This app's access to Capy lapsed after 30 days unused, so nothing was changed.",
		})
	case err != nil:
		a.fail(w, err)
	default:
		return writeActor{callID: mcp.CallID, mcp: true}, true
	}
	return writeActor{}, false
}
