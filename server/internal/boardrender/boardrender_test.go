package boardrender

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// The service answers a board with its picture, or a board the page refuses
// with its reason (422).
func TestRenderAnswersThePictureOrTheRefusal(t *testing.T) {
	var sent []byte
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent, _ = io.ReadAll(r.Body)
		if r.URL.Path != "/render" || r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		if string(sent) == "bad" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = w.Write([]byte(`{"message":"the board does not load"}`))
			return
		}
		w.Header().Set("Content-Type", "image/webp")
		_, _ = w.Write([]byte("RIFF-picture"))
	}))
	defer srv.Close()
	c := New(srv.URL)

	picture, err := c.Render(context.Background(), []byte("board"))
	if err != nil || picture.Type != "image/webp" || !bytes.Equal(picture.Data, []byte("RIFF-picture")) ||
		string(sent) != "board" {
		t.Fatalf("picture %+v, err %v, sent %q", picture, err, sent)
	}
	var refused *Refused
	if _, err := c.Render(context.Background(), []byte("bad")); !errors.As(err, &refused) ||
		refused.Reason != "the board does not load" {
		t.Fatalf("refusal err %v", err)
	}
}
