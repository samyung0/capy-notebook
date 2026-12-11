package ops

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// CollaborationMemory is the collaboration server's memory admission as its
// /metrics reads it (todo-collab-memory.md, Watching it): what it uses (RSS
// plus swap) against its share, the swap within it, and the loads and
// transients it refused for memory in the last 24 hours.
type CollaborationMemory struct {
	UsedBytes    int64 `json:"usedBytes"`
	SwapBytes    int64 `json:"swapBytes"`
	ShareBytes   int64 `json:"shareBytes"`
	ReserveBytes int64 `json:"reserveBytes"`
	Refusals24h  int64 `json:"refusals24h"`
}

// CollaborationHealth is the Health page's collaboration card: the memory
// reading, or why it could not be read (the rest of the page stands).
type CollaborationHealth struct {
	Memory *CollaborationMemory `json:"memory"`
	Error  string               `json:"error,omitempty"`
}

// CollaborationMetrics reads the collaboration server's /metrics with the
// secret that opens it alone (OPS_COLLABORATION_URL,
// OPS_COLLABORATION_METRICS_SECRET).
type CollaborationMetrics struct {
	URL    string
	Secret string
	Client *http.Client
}

// metricsWait bounds the read, so a collaboration server that hangs leaves
// the Health page answering.
const metricsWait = 3 * time.Second

// Health reads the card's numbers.
func (m CollaborationMetrics) Health(ctx context.Context) CollaborationHealth {
	memory, err := m.memory(ctx)
	if err != nil {
		return CollaborationHealth{Error: err.Error()}
	}
	return CollaborationHealth{Memory: &memory}
}

func (m CollaborationMetrics) memory(ctx context.Context) (CollaborationMemory, error) {
	ctx, cancel := context.WithTimeout(ctx, metricsWait)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(m.URL, "/")+"/metrics", nil)
	if err != nil {
		return CollaborationMemory{}, err
	}
	req.Header.Set("X-Collaboration-Secret", m.Secret)
	response, err := m.Client.Do(req)
	if err != nil {
		return CollaborationMemory{}, fmt.Errorf("collaboration metrics: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return CollaborationMemory{}, fmt.Errorf("collaboration metrics: %s", response.Status)
	}
	return parseCollaborationMemory(io.LimitReader(response.Body, 1<<20))
}

// parseCollaborationMemory reads the memory lines of the Prometheus text the
// collaboration server writes (`memory.rs`). Every one is required: a
// missing used reading (the server could not read its own) is an error, not
// a zero.
func parseCollaborationMemory(text io.Reader) (CollaborationMemory, error) {
	var out CollaborationMemory
	fields := map[string]*int64{
		"capy_collaboration_memory_used_bytes":    &out.UsedBytes,
		"capy_collaboration_swap_bytes":           &out.SwapBytes,
		"capy_collaboration_memory_share_bytes":   &out.ShareBytes,
		"capy_collaboration_memory_reserve_bytes": &out.ReserveBytes,
		"capy_collaboration_memory_refusals_24h":  &out.Refusals24h,
	}
	seen := map[string]bool{}
	scanner := bufio.NewScanner(text)
	for scanner.Scan() {
		name, value, ok := strings.Cut(scanner.Text(), " ")
		target, wanted := fields[name]
		if !ok || !wanted {
			continue
		}
		parsed, err := strconv.ParseInt(strings.TrimSpace(value), 10, 64)
		if err != nil {
			return CollaborationMemory{}, fmt.Errorf("collaboration metrics: %s is not a number", name)
		}
		*target = parsed
		seen[name] = true
	}
	if err := scanner.Err(); err != nil {
		return CollaborationMemory{}, fmt.Errorf("collaboration metrics: %w", err)
	}
	for name := range fields {
		if !seen[name] {
			return CollaborationMemory{}, fmt.Errorf("collaboration metrics: no %s", name)
		}
	}
	return out, nil
}
