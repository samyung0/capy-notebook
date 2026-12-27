package httpapi_test

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"net/http"
	"testing"
	"time"
)

// A turn asks its browsers for a PDF page, and the page its owner's browser
// draws goes on to the pipeline with its size.
func TestATurnGetsAPageItsBrowserDrew(t *testing.T) {
	pipe := newStopPipe(func(io.Writer, string) {})
	pipe.first = append(pipe.first, `{"type":"page_request","callId":"c2","fileId":"f_1","page":3,"bbox":[0,0,500,500],"edge":1568}`)
	run := startStopTurn(t, pipe, nil)
	_, events := run.resume(t, "u_editor")
	deadline := time.After(5 * time.Second)
	for asked := false; !asked; {
		select {
		case ev := <-events:
			asked = ev.Type == "page_request" && ev.CallID == "c2" && ev.FileID == "f_1" && ev.Page == 3 && len(ev.Bbox) == 4 && ev.Edge == 1568
		case <-deadline:
			t.Fatal("the browser was not asked for the page")
		}
	}

	var drawn bytes.Buffer
	if err := jpeg.Encode(&drawn, image.NewGray(image.Rect(0, 0, 40, 30)), nil); err != nil {
		t.Fatal(err)
	}
	page := base64.StdEncoding.EncodeToString(drawn.Bytes())
	send := func(user, jpeg string) int {
		return doAsUser(t, run.h, http.MethodPost, fmt.Sprintf("/api/conversations/%s/messages/%s/page", run.convID, run.msgID),
			user, map[string]any{"callId": "c2", "jpeg": jpeg}).Code
	}
	if code := send("u_owner", page); code != http.StatusNotFound {
		t.Fatalf("another member's page: status %d", code)
	}
	if code := send("u_editor", base64.StdEncoding.EncodeToString([]byte("no picture"))); code != http.StatusBadRequest {
		t.Fatalf("no picture: status %d", code)
	}
	if code := send("u_editor", page); code != http.StatusNoContent {
		t.Fatalf("the drawn page: status %d", code)
	}
	pipe.mu.Lock()
	defer pipe.mu.Unlock()
	if got := pipe.page; got["assistantMessageId"] != run.msgID || got["callId"] != "c2" || got["jpeg"] != page || got["width"] != 40.0 || got["height"] != 30.0 {
		t.Fatalf("the pipeline got %v", got)
	}
}
