package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// Record the browser-sized waves separately, including the requests that
// only arrive once the gateway sends the first SSE comment.
func TestWorkspaceArrivals(t *testing.T) {
	for _, tc := range []struct {
		name, role    string
		direct, phone bool
		assignments   int
	}{
		{"home", "owner", false, false, 0},
		{"desktop", "owner", true, false, 1},
		{"phone", "viewer", true, true, 0},
		{"staff", "editor", true, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			counts := map[string]int{}
			wave := make(chan struct{}, 1)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := r.Method + " " + r.URL.RequestURI()
				mu.Lock()
				counts[path]++
				tree := counts["GET /api/workspaces/w/topics"] == 2 &&
					counts["GET /api/workspaces/w/materials"] == 2 &&
					counts["GET /api/workspaces/w/files"] == 2
				shell := counts["GET /api/todo"] == 2 && counts["GET /api/notifications/unread-count"] == 2
				if (tc.direct && tree) || (!tc.direct && shell) {
					select {
					case wave <- struct{}{}:
					default:
					}
				}
				mu.Unlock()
				switch r.URL.Path {
				case "/api/workspaces":
					fmt.Fprintf(w, `[{"id":"w","kind":"class","role":"%s"}]`, tc.role)
				case "/api/workspaces/w/visit":
					w.WriteHeader(http.StatusNoContent)
				case "/api/stream":
					fmt.Fprintln(w, ": open")
					w.(http.Flusher).Flush()
					<-r.Context().Done()
				default:
					fmt.Fprint(w, "[]")
				}
			}))
			defer srv.Close()
			u := user{
				api: srv.Client(), streams: srv.Client(), target: srv.URL, rec: newRecorder(),
				tab: tab{library: true, phone: tc.phone, fetched: map[string]time.Time{}, pdfs: map[string][]string{}},
			}
			ctx := t.Context()
			u.land(ctx, tc.direct)
			if tc.direct {
				u.enterWorkspace(ctx, "w", true)
				u.visit(ctx, "w")
			}
			defer u.tab.stopStream()
			select {
			case <-wave:
			case <-time.After(5 * time.Second):
				t.Fatal("missing stream reconciliation")
			}
			mu.Lock()
			defer mu.Unlock()
			check := func(route string, n int) {
				t.Helper()
				if counts[route] != n {
					t.Errorf("%s: got %d, want %d", route, counts[route], n)
				}
			}
			check("GET "+workspaceList, 1)
			check("GET /api/workspaces/w/assignments?closed=true&done=true&pending=true", tc.assignments)
			if tc.direct {
				check("POST /api/workspaces/w/visit", 1)
				check("GET /api/workspaces/w/dashboard", 1)
				check("GET /api/learning/continue?workspaceId=w", 1)
				check("GET /api/workspaces/w/recent", 1)
				check("GET /api/stream?workspace=w", 1)
				if tc.phone {
					check("GET /api/notifications/unread-count", 0)
				} else {
					check("GET /api/notifications/unread-count", 1)
				}
			} else {
				check("GET /api/tags", 1)
				check("GET /api/stream", 1)
			}
		})
	}
}
