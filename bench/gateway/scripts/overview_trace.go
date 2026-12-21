// Loaded only by overview-overlay.py. Never log identities, SQL or arguments.
package store

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type overviewKey struct{}
type overviewTimer struct{}
type overviewTrace struct {
	EndMS        int64                      `json:"end_ms"`
	Elapsed      int64                      `json:"elapsed_us"`
	Acquire      int64                      `json:"acquire_us"`
	Query        int64                      `json:"query_us"`
	Acquisitions int                        `json:"acquisitions"`
	Queries      int                        `json:"queries"`
	Methods      map[string]*overviewMethod `json:"methods"`
}
type overviewMethod struct {
	Calls int   `json:"calls"`
	US    int64 `json:"us"`
}
type overviewTracer struct{ methods sync.Map }

func tracedPool(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	cfg.ConnConfig.Tracer = &overviewTracer{}
	return pgxpool.NewWithConfig(ctx, cfg)
}

// Each Overview request reads sequentially, using a separate trace.
func traceOverview(ctx context.Context) (context.Context, func()) {
	if ctx.Value(overviewKey{}) != nil {
		return ctx, func() {}
	}
	p := &overviewTrace{Methods: map[string]*overviewMethod{}}
	start := time.Now()
	return context.WithValue(ctx, overviewKey{}, p), func() {
		p.Elapsed = time.Since(start).Microseconds()
		p.EndMS = time.Now().UnixMilli()
		line, err := json.Marshal(p)
		if err != nil {
			panic(err)
		}
		fmt.Fprintf(os.Stderr, "overview-trace %s\n", line)
	}
}

func (t *overviewTracer) TraceAcquireStart(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireStartData) context.Context {
	if ctx.Value(overviewKey{}) == nil {
		return ctx
	}
	return context.WithValue(ctx, overviewTimer{}, time.Now())
}
func (t *overviewTracer) TraceAcquireEnd(ctx context.Context, _ *pgxpool.Pool, _ pgxpool.TraceAcquireEndData) {
	if p, ok := ctx.Value(overviewKey{}).(*overviewTrace); ok {
		p.Acquisitions++
		p.Acquire += time.Since(ctx.Value(overviewTimer{}).(time.Time)).Microseconds()
	}
}

type overviewQuery struct {
	start  time.Time
	method string
}

func (t *overviewTracer) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if ctx.Value(overviewKey{}) == nil {
		return ctx
	}
	name, ok := t.methods.Load(d.SQL)
	if !ok {
		var pcs [28]uintptr
		frames := runtime.CallersFrames(pcs[:runtime.Callers(2, pcs[:])])
		name = "other"
		for {
			f, more := frames.Next()
			if _, method, found := strings.Cut(f.Function, "/store.(*Store)."); found {
				name = method
				break
			}
			if !more {
				break
			}
		}
		t.methods.Store(d.SQL, name)
	}
	return context.WithValue(ctx, overviewTimer{}, overviewQuery{time.Now(), name.(string)})
}

func (t *overviewTracer) TraceQueryEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryEndData) {
	if p, ok := ctx.Value(overviewKey{}).(*overviewTrace); ok {
		q := ctx.Value(overviewTimer{}).(overviewQuery)
		p.record(q, 1)
	}
}

// A batch holds one connection for several statements. Time the whole
// round trip once and count the statements separately.
func (*overviewTracer) TraceBatchStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceBatchStartData) context.Context {
	if ctx.Value(overviewKey{}) == nil {
		return ctx
	}
	return context.WithValue(ctx, overviewTimer{}, overviewBatch{start: time.Now(), count: d.Batch.Len()})
}

type overviewBatch struct {
	start time.Time
	count int
}

func (*overviewTracer) TraceBatchQuery(context.Context, *pgx.Conn, pgx.TraceBatchQueryData) {}

func (*overviewTracer) TraceBatchEnd(ctx context.Context, _ *pgx.Conn, _ pgx.TraceBatchEndData) {
	if p, ok := ctx.Value(overviewKey{}).(*overviewTrace); ok {
		b := ctx.Value(overviewTimer{}).(overviewBatch)
		p.record(overviewQuery{b.start, "batch"}, b.count)
	}
}

func (p *overviewTrace) record(q overviewQuery, count int) {
	us := time.Since(q.start).Microseconds()
	p.Queries += count
	p.Query += us
	if p.Methods[q.method] == nil {
		p.Methods[q.method] = &overviewMethod{}
	}
	p.Methods[q.method].Calls++
	p.Methods[q.method].US += us
}
