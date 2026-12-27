package httpapi

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/httpapi/apimodel"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/pipeline"
)

// A PDF page a running turn looks at (capture_page): the pipeline's
// page_request event goes to the turn's browsers, one draws the page and posts
// it here, and it goes on to the pipeline, which is waiting for it.

const chatPageMaxBody = drawnPageBytes*4/3 + 4<<10

type chatPageInput struct {
	ID        string `path:"id" doc:"Conversation id"`
	MessageID string `path:"messageId" doc:"The turn's assistant message id"`
	Body      apimodel.ChatPageReq
}

// sendChatPage gives a running turn the page it asked its browser for. A turn
// that has ended, or has its page from another tab, does nothing with it.
func (a *api) sendChatPage(ctx context.Context, in *chatPageInput) (*Empty, error) {
	if _, err := a.s.GetConversation(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	var width, height int
	if in.Body.JPEG != "" {
		var ok bool
		if width, height, ok = drawnPageSize(in.Body.JPEG); !ok {
			return nil, huma.Error400BadRequest("The page is not a JPEG of at most 1 MB and 5 megapixels.")
		}
	}
	found, _ := a.turns.Load(in.MessageID)
	run, _ := found.(*runningTurn)
	if run == nil || run.convID != in.ID || a.pipe == nil {
		return &Empty{}, nil
	}
	sendCtx, cancel := obs.Detach(ctx, 10*time.Second)
	defer cancel()
	_, err := a.pipe.PostRaw(sendCtx, "/chat/page", map[string]any{
		"assistantMessageId": in.MessageID, "callId": in.Body.CallID,
		"jpeg": in.Body.JPEG, "width": width, "height": height,
	})
	var refused *pipeline.Error
	if errors.As(err, &refused) && refused.Status == http.StatusNotFound {
		return &Empty{}, nil
	}
	return &Empty{}, hErr(err)
}
