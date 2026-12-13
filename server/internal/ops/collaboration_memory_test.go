package ops

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// todo-collab-memory.md step 6: the Health card reads the collaboration
// server's memory lines with its secret; a server whose used reading is
// missing, or that does not answer, gives the card an error, never zeros.
func TestCollaborationMemoryIsReadFromItsMetrics(t *testing.T) {
	t.Parallel()
	metrics := strings.Join([]string{
		"capy_collaboration_process_rss_bytes 999",
		"capy_collaboration_memory_used_bytes 734003200",
		"capy_collaboration_swap_bytes 104857600",
		"capy_collaboration_memory_share_bytes 2684354560",
		"capy_collaboration_memory_reserve_bytes 576716800",
		`capy_collaboration_memory_refusals_total{path="join"} 4`,
		"capy_collaboration_memory_refusals_24h 3",
		"",
	}, "\n")
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/metrics" || r.Header.Get("X-Collaboration-Secret") != "secret" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_, _ = w.Write([]byte(metrics))
	}))
	defer srv.Close()
	got := CollaborationMetrics{URL: srv.URL, Secret: "secret", Client: srv.Client()}.Health(t.Context())
	want := CollaborationMemory{
		UsedBytes: 734003200, SwapBytes: 104857600, ShareBytes: 2684354560,
		ReserveBytes: 576716800, Refusals24h: 3,
	}
	if got.Memory == nil || *got.Memory != want || got.Error != "" {
		t.Fatalf("got %+v, want %+v", got, want)
	}
	unread := strings.Replace(metrics, "capy_collaboration_memory_used_bytes 734003200\n", "", 1)
	if _, err := parseCollaborationMemory(strings.NewReader(unread)); err == nil {
		t.Fatal("a reading without used parsed")
	}
	refused := CollaborationMetrics{URL: srv.URL, Secret: "wrong", Client: srv.Client()}.Health(t.Context())
	if refused.Memory != nil || refused.Error == "" {
		t.Fatalf("an unauthorized read gave %+v", refused)
	}
}
