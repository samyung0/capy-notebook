// Package boardrender asks the board render service (board-render/, Epo
// 2026-12-08) for a question canvas's picture: the app's own picture code
// (toImage) in a headless Chromium, so it is the picture Done makes.
package boardrender

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"time"
)

// pictureMax bounds what the service answers: toImage keeps a picture under
// 300 KiB.
const pictureMax = 1 << 20

// timeout covers one render (20 s at most in the service) and the renders
// queued before it.
const timeout = 45 * time.Second

// pictureTypes are the formats toImage writes.
var pictureTypes = []string{"image/webp", "image/jpeg", "image/png"}

// Client calls the service at its base URL (BOARD_RENDER_URL).
type Client struct {
	url  string
	http *http.Client
}

// New is a client of the service at url.
func New(url string) *Client {
	return &Client{url: url, http: &http.Client{Timeout: timeout}}
}

// Picture is a rendered board: its bytes and their type.
type Picture struct {
	Data []byte
	Type string
}

// Refused is a board the page refused, with its reason: the board, not the
// service, is at fault.
type Refused struct{ Reason string }

func (r *Refused) Error() string { return "the board could not be drawn: " + r.Reason }

// Render draws a board (its saved document, a Yjs v1 update). A board the page
// refuses is a *Refused; any other failure is the service's.
func (c *Client) Render(ctx context.Context, board []byte) (Picture, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url+"/render", bytes.NewReader(board))
	if err != nil {
		return Picture{}, err
	}
	req.Header.Set("Content-Type", "application/octet-stream")
	res, err := c.http.Do(req)
	if err != nil {
		return Picture{}, fmt.Errorf("board render: %w", err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, pictureMax+1))
	if err != nil {
		return Picture{}, fmt.Errorf("board render: %w", err)
	}
	switch res.StatusCode {
	case http.StatusOK:
	case http.StatusUnprocessableEntity:
		var refused struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(body, &refused)
		return Picture{}, &Refused{Reason: refused.Message}
	default:
		return Picture{}, fmt.Errorf("board render: %s", res.Status)
	}
	kind := res.Header.Get("Content-Type")
	switch {
	case len(body) > pictureMax:
		return Picture{}, errors.New("board render: the picture is over 1 MiB")
	case len(body) == 0 || !slices.Contains(pictureTypes, kind):
		return Picture{}, fmt.Errorf("board render: answered %q, not a picture", kind)
	}
	return Picture{Data: body, Type: kind}, nil
}
