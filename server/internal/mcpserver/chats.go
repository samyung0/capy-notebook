package mcpserver

import (
	"context"
	"strconv"
	"time"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

type listChatsIn struct {
	WorkspaceID    string `json:"workspace_id,omitempty"`
	ConversationID string `json:"conversation_id,omitempty"`
	Archived       bool   `json:"archived,omitempty"`
	Limit          int    `json:"limit,omitempty"`
	Cursor         string `json:"cursor,omitempty"`
}

type listChatsOut struct {
	Conversations *[]chat        `json:"conversations,omitempty" jsonschema:"Without conversation_id: the chats"`
	Conversation  *chat          `json:"conversation,omitempty" jsonschema:"With conversation_id: that chat"`
	Messages      *[]chatMessage `json:"messages,omitempty" jsonschema:"With conversation_id: its messages, oldest first"`
	NextCursor    string         `json:"next_cursor,omitempty" jsonschema:"Pass as cursor for the next page"`
}

type chat struct {
	ID          string    `json:"id"`
	WorkspaceID string    `json:"workspace_id,omitempty" jsonschema:"Absent for an account chat"`
	Title       string    `json:"title"`
	CreatedAt   time.Time `json:"created_at"`
	UpdatedAt   time.Time `json:"updated_at"`
	Pinned      bool      `json:"pinned,omitempty"`
	Archived    bool      `json:"archived,omitempty"`
	Running     bool      `json:"running,omitempty" jsonschema:"An answer is still being written"`
}

type chatMessage struct {
	ID               string    `json:"id"`
	Role             string    `json:"role" jsonschema:"user or assistant"`
	Status           string    `json:"status" jsonschema:"streaming, complete, aborted or error"`
	Content          string    `json:"content"`
	ContentTruncated bool      `json:"content_truncated,omitempty" jsonschema:"The content was cut to fit one result"`
	CreatedAt        time.Time `json:"created_at"`
}

// listChats reads the caller's own chats (§5, D26): GET /api/conversations or
// /api/workspaces/{id}/conversations, or one chat's GET
// /api/conversations/{id} and its messages, which the route returns whole and
// the tool pages.
func (t *tools) listChats(ctx context.Context, c *call, in listChatsIn) (listChatsOut, error) {
	var out listChatsOut
	if in.ConversationID != "" {
		if in.WorkspaceID != "" || in.Archived || in.Limit != 0 {
			return out, refusal("conversation_id takes cursor only")
		}
		var conv apimodel.Conversation
		if err := t.get(ctx, c, pathOf("conversations", in.ConversationID), nil, &conv); err != nil {
			return out, err
		}
		var messages []apimodel.Message
		if err := t.get(ctx, c, pathOf("conversations", in.ConversationID, "messages"), nil, &messages); err != nil {
			return out, err
		}
		c.touch(conv.WorkspaceID, store.MCPItem{Kind: store.MCPItemChat, ID: conv.ID})
		row := chatRow(conv)
		out.Conversation = &row
		room := resultBudget - size(out) - 64
		rows := make([]chatMessage, 0, len(messages))
		for _, m := range messages {
			msg := chatMessage{ID: m.ID, Role: m.Role, Status: m.Status, Content: m.Content, CreatedAt: m.CreatedAt}
			// One message longer than a result keeps its start.
			if over := size(msg) - room; over > 0 {
				msg.Content, msg.ContentTruncated = cut(msg.Content, len(msg.Content)-over-64), true
			}
			rows = append(rows, msg)
		}
		page, next, err := pageRows(rows, in.Cursor, room, size)
		out.Messages, out.NextCursor = &page, next
		return out, err
	}
	query := map[string][]string{}
	if in.Archived {
		query["archived"] = []string{"true"}
	}
	if in.Limit > 0 {
		query["limit"] = []string{strconv.Itoa(in.Limit)}
	}
	if in.Cursor != "" {
		query["cursor"] = []string{in.Cursor}
	}
	path := "/api/conversations"
	if in.WorkspaceID != "" {
		path = pathOf("workspaces", in.WorkspaceID, "conversations")
	}
	var page apimodel.ConversationPage
	if err := t.get(ctx, c, path, query, &page); err != nil {
		return out, err
	}
	c.touch(in.WorkspaceID, store.MCPItem{})
	chats := []chat{}
	for _, conv := range page.Items {
		chats = append(chats, chatRow(conv))
	}
	out.Conversations = &chats
	out.NextCursor = page.NextCursor
	return out, nil
}

func chatRow(conv apimodel.Conversation) chat {
	return chat{ID: conv.ID, WorkspaceID: conv.WorkspaceID, Title: conv.Title, CreatedAt: conv.CreatedAt,
		UpdatedAt: conv.UpdatedAt, Pinned: conv.PinnedAt != nil, Archived: conv.ArchivedAt != nil, Running: conv.Running}
}

// cut keeps at most n bytes of s, on a rune boundary.
func cut(s string, n int) string {
	if n <= 0 {
		return ""
	}
	if n >= len(s) {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
