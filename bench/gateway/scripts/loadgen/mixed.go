package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"sync/atomic"
	"time"
)

// Each live visit uses the real material token. The companion runs on the
// generator and holds the WebSocket while the tab reads or answers.
var mixedURL = os.Getenv("MIXED_WS")
var failedVisits atomic.Int64

func (u *user) ticket(ctx context.Context, id string, write bool) string {
	var out struct{ Token string }
	var body any
	label := "/api/materials/{id}/collaboration-token"
	if !write {
		body = map[string]string{"access": "read"}
		label += " (read)"
	}
	if err := u.call(ctx, http.MethodPost, "/api/materials/"+id+"/collaboration-token", label, body, &out, http.StatusCreated); err != nil {
		return ""
	}
	return out.Token
}

func (u *user) live(ctx context.Context, id, kind string, work func()) {
	// Stop opening rooms before cancellation can interrupt their token request.
	deadline, _ := ctx.Deadline()
	if time.Until(deadline) < 500*time.Millisecond {
		u.sleep(ctx, time.Until(deadline))
		return
	}
	write := (kind == "note" && u.rng.IntN(4) != 0) || (kind == "canvas" && os.Getenv("MIXED_INK") == "1")
	token := u.ticket(ctx, id, write)
	if token == "" {
		if ctx.Err() == nil {
			failedVisits.Add(1)
		}
		u.sleep(ctx, 5*time.Second)
		return
	}
	observer := ""
	if kind == "note" && write && u.rng.IntN(3) == 0 {
		observer = u.ticket(ctx, id, false)
		if observer == "" && ctx.Err() == nil {
			failedVisits.Add(1)
		}
	}

	// A visit crossing the measurement boundary finishes just after it.
	// Ending all of them a second early starts a synchronized wave of new
	// pages in the last measured second.
	tail := 2 * time.Second
	if u.group != nil {
		// Keep the HTTP window fixed and stagger the last live departures.
		tail += time.Duration(u.rng.IntN(10001)) * time.Millisecond
	}
	duration := min(time.Duration(20+u.rng.IntN(46))*time.Second, time.Until(deadline)+tail)
	if ctx.Err() != nil {
		return
	}
	payload := map[string]any{
		"url": mixedURL, "token": token, "observerToken": observer,
		"document": id, "kind": kind, "durationMs": duration.Milliseconds(),
		"write": write, "seed": randomID(),
	}
	if u.group != nil {
		payload["actor"] = u.id
	}
	raw, _ := json.Marshal(payload)
	all(work, func() {
		// Wait for the companion to report its last ACKs even after the HTTP window ends.
		visitCtx, cancel := context.WithTimeout(context.Background(), duration+25*time.Second)
		defer cancel()
		req, _ := http.NewRequestWithContext(visitCtx, http.MethodPost, "http://127.0.0.1:9191/visit", bytes.NewReader(raw))
		res, err := http.DefaultClient.Do(req)
		if err == nil {
			defer res.Body.Close()
			var result struct {
				OK     bool
				Reason string
			}
			err = json.NewDecoder(res.Body).Decode(&result)
			if err == nil && !result.OK {
				err = fmt.Errorf("live %s: %s", kind, result.Reason)
			}
		}
		if err != nil {
			failedVisits.Add(1)
			u.rec.sample("live "+kind, err)
			u.sleep(ctx, duration)
		}
	})
}
