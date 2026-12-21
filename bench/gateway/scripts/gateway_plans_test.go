package store

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

const planSeed = `
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
INSERT INTO users(id,name,email)
SELECT 'bp_u'||i,'Bench '||i,'bp'||i||'@example.test' FROM generate_series(1,3000) i;
INSERT INTO workspaces(id,user_id,name,kind)
SELECT 'bp_w'||i,'bp_u'||i,'Class '||i,'class' FROM generate_series(1,1500) i;
INSERT INTO workspace_members(workspace_id,user_id,role)
SELECT 'bp_w'||i,'bp_u'||(1500+i),'viewer' FROM generate_series(1,1500) i;
INSERT INTO workspace_members(workspace_id,user_id,role)
SELECT 'bp_w'||i,'bp_u1501','viewer' FROM generate_series(2,16) i;
INSERT INTO workspace_members(workspace_id,user_id,role)
VALUES ('bp_w3','bp_u3000','editor'), ('bp_w4','bp_u3000','editor');
INSERT INTO materials(id,workspace_id,created_by,owner_user_id,kind,title,hidden)
SELECT 'bp_m'||i||'_'||j,'bp_w'||i,'bp_u'||i,'bp_u'||i,
CASE WHEN j%2=0 THEN 'quiz' ELSE 'flashcards' END,'Lecture '||j,j%5=0
FROM generate_series(1,1500) i CROSS JOIN LATERAL generate_series(1,CASE WHEN i=1 THEN 400 ELSE 20 END) j;
INSERT INTO files(id,workspace_id,user_id,created_by,name,kind,size_bytes)
SELECT 'bp_f'||i||'_'||j,'bp_w'||i,'bp_u'||i,'bp_u'||i,'Lecture '||j||'.pdf','pdf',j*100
FROM generate_series(1,1500) i CROSS JOIN LATERAL generate_series(1,CASE WHEN i=1 THEN 700 ELSE 3 END) j;
INSERT INTO assignments(id,workspace_id,created_by,kind,title,assign_all)
SELECT 'bp_a'||i||'_'||j,'bp_w'||i,'bp_u'||i,'unmarked','Read '||j,j%3<>0
FROM generate_series(1,1500) i CROSS JOIN LATERAL generate_series(1,CASE WHEN i=1 THEN 200 WHEN i=2 THEN 0 ELSE 10 END) j;
INSERT INTO assignment_assignees(assignment_id,user_id)
SELECT id,created_by FROM assignments WHERE id LIKE 'bp!_a%' ESCAPE '!' AND NOT assign_all;
ANALYZE;
`

// Capture just the store read under test, skipping the class lookup
// before To do and any follow-up hydration.
type planCapture struct{ sql string }

func (p *planCapture) TraceQueryStart(ctx context.Context, _ *pgx.Conn, d pgx.TraceQueryStartData) context.Context {
	if p.sql == "" && (strings.HasPrefix(d.SQL, "SELECT u.type, u.id, u.key") ||
		strings.HasPrefix(d.SQL, "SELECT "+materialColsM) ||
		strings.HasPrefix(d.SQL, "SELECT "+assignmentCols)) {
		p.sql = d.SQL
	}
	return ctx
}
func (*planCapture) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

type planInput struct {
	name  string
	args  []any
	count int
}
type planProbe struct {
	name, sql, current string
	inputs             []planInput
	ordered            bool
}

func planQueries(t *testing.T, dsn string) []planProbe {
	ctx := t.Context()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	tr := new(planCapture)
	cfg.ConnConfig.Tracer = tr
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	s := NewWithPool(pool)
	var out []planProbe
	add := func(name string, err error, ordered bool, inputs ...planInput) {
		t.Helper()
		if err != nil || !strings.HasPrefix(tr.sql, "SELECT ") {
			t.Fatalf("capture %s %v", name, err)
		}
		// Reverse just the projection or predicate to reproduce the previous SQL.
		from, to := "a.workspace_id = $1", "a.workspace_id = ANY($1)"
		if ordered {
			from, to = "u.key, u.at, u.kind", "u.key, u.at, u.name, u.size, u.kind, u.ws_name"
		} else if name == "history" {
			from, to = "WHERE m.id = $1", "WHERE m.id = ANY($1)"
		}
		if strings.Count(tr.sql, from) != 1 {
			t.Fatalf("review SQL for %s", name)
		}
		baseline := strings.Replace(tr.sql, from, to, 1)
		out = append(out, planProbe{name, baseline, tr.sql, inputs, ordered})
		tr.sql = ""
	}
	checkBatch := func(err error) {
		t.Helper()
		last := out[len(out)-1]
		if err != nil || tr.sql != last.sql {
			t.Fatalf("%s batch query changed or failed: %v", last.name, err)
		}
		tr.sql = ""
	}
	for _, all := range []bool{false, true} {
		_, err := s.ListItems(ctx, "bp_missing", ItemListFilter{All: all, Limit: 40})
		inputs := []planInput{
			{"regular", []any{"bp_u3", 41}, 23},
			{"large", []any{"bp_u1", 41}, 41},
			{"empty", []any{"bp_u2999", 41}, 0},
		}
		name := "files"
		if all {
			name = "files-all"
			inputs[2] = planInput{"viewer", []any{"bp_u1503", 41}, 19}
		}
		add(name, err, true, inputs...)
	}
	missing := "bp_missing"
	_, err = s.materialSizes(ctx, missing, []HistoryRow{{MaterialID: &missing}})
	history := func(label, user string, ws, n, want int) planInput {
		ids := make([]string, n)
		for i := range ids {
			ids[i] = fmt.Sprintf("bp_m%d_%d", ws, i+1)
		}
		return planInput{label, []any{ids, user}, want}
	}
	add("history", err, false,
		history("regular", "bp_u3", 3, 1, 1),
		history("two", "bp_u3", 3, 2, 2),
		history("six", "bp_u3", 3, 6, 6),
		history("large", "bp_u1", 1, 30, 30),
		history("viewer", "bp_u1503", 3, 20, 16),
		history("visible", "bp_u1503", 3, 1, 1),
		planInput{"hidden", []any{[]string{"bp_m3_5"}, "bp_u1503"}, 0},
		history("unrelated", "bp_u1504", 3, 1, 0))
	other := "bp_missing2"
	_, err = s.materialSizes(ctx, missing, []HistoryRow{{MaterialID: &missing}, {MaterialID: &other}})
	checkBatch(err)
	var classes []string
	for i := 1; i <= 16; i++ {
		classes = append(classes, fmt.Sprintf("bp_w%d", i))
	}
	for _, staff := range []bool{false, true} {
		user, name := "bp_u1502", "member"
		if staff {
			user, name = "bp_u2", "staff"
		}
		_, err = s.ListTodo(ctx, user, time.Now())
		todo := func(label string, id, n int) planInput {
			user := id
			if !staff {
				user += 1500
			}
			return planInput{label, []any{[]string{fmt.Sprintf("bp_w%d", id)}, fmt.Sprintf("bp_u%d", user)}, n}
		}
		if staff {
			add(name, err, false, todo("regular", 3, 3), todo("large", 1, 66), todo("empty", 2, 0))
			_, err = s.ListTodo(ctx, "bp_u3000", time.Now())
		} else {
			add(name, err, false, todo("regular", 3, 7), planInput{"large", []any{classes, "bp_u1501"}, 232}, todo("empty", 2, 0))
			_, err = s.ListTodo(ctx, "bp_u1501", time.Now())
		}
		checkBatch(err)
	}
	return out
}

func (p planProbe) read(t *testing.T, c *pgx.Conn, in planInput) []string {
	t.Helper()
	rows, err := c.Query(t.Context(), p.sql, in.args...)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var result []string
	for rows.Next() {
		values := rows.RawValues()
		// Files selected by added date only use these columns for lookup and cursor.
		if p.ordered && len(values) == 8 {
			values = [][]byte{values[0], values[1], values[2], values[3], values[6]}
		}
		b, err := json.Marshal(values)
		if err != nil {
			t.Fatal(err)
		}
		result = append(result, string(b))
	}
	if rows.Err() != nil || len(result) != in.count {
		t.Fatalf("%s %s: got %d rows want %d: %v", p.name, in.name, len(result), in.count, rows.Err())
	}
	if !p.ordered {
		slices.Sort(result)
	}
	return result
}

// Multi-ID requests still use the original batched query.
func (p planProbe) updated() planProbe {
	p.sql = p.current
	if p.ordered {
		return p
	}
	var inputs []planInput
	for _, in := range p.inputs {
		ids := in.args[0].([]string)
		if len(ids) != 1 {
			continue
		}
		in.args = []any{ids[0], in.args[1]}
		inputs = append(inputs, in)
	}
	p.inputs = inputs
	return p
}

func (p planProbe) measure(t *testing.T, dsn, mode string, pass int, want map[string][]string) {
	t.Helper()
	ctx := t.Context()
	c, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(ctx)
	if mode == "current" {
		candidate := p.updated()
		if candidate.sql == p.sql || len(candidate.inputs) == 0 {
			t.Fatal("review SQL for", p.name)
		}
		p = candidate
	} else if _, err = c.Exec(ctx, "SET plan_cache_mode="+mode); err != nil {
		t.Fatal(err)
	}
	// Count initial planning separately from subsequent calls in this session.
	block := func(in planInput, n int, label string) {
		t.Helper()
		if _, err := c.Exec(ctx, "SELECT pg_stat_statements_reset()"); err != nil {
			t.Fatal(err)
		}
		for range n {
			if !slices.Equal(p.read(t, c, in), want[in.name]) {
				t.Fatalf("mismatch %s %s %s", p.name, in.name, mode)
			}
		}
		var calls, plans, custom, generic int
		var planMS, execMS float64
		err = c.QueryRow(ctx, `SELECT calls,plans,total_plan_time,total_exec_time
 FROM pg_stat_statements WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
 AND toplevel AND left(query,16)=$1`, p.sql[:16]).Scan(&calls, &plans, &planMS, &execMS)
		if err != nil || calls != n {
			t.Fatalf("stats %s %d %v", p.name, calls, err)
		}
		if err = c.QueryRow(ctx, `SELECT custom_plans,generic_plans FROM pg_prepared_statements WHERE statement=$1`, p.sql).Scan(&custom, &generic); err != nil {
			t.Fatal(err)
		}
		fmt.Printf("plan %s %s %s %d %d %d %d %d %.5f %.5f\n", p.name, label, mode, pass, calls, plans, custom, generic, planMS/float64(calls), execMS/float64(calls))
	}
	block(p.inputs[0], 6, "first6")
	for _, in := range p.inputs {
		block(in, 30, in.name)
	}
}

func TestGatewayPlans(t *testing.T) {
	ctx := t.Context()
	dsn := testdb.URL(t)
	setup, err := pgx.Connect(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer setup.Close(ctx)
	if _, err = setup.Exec(ctx, planSeed); err != nil {
		t.Fatal(err)
	}
	for _, p := range planQueries(t, dsn) {
		want := make(map[string][]string)
		for _, in := range p.inputs {
			want[in.name] = p.read(t, setup, in)
		}
		for pass, mode := range []string{"auto", "force_generic_plan", "force_custom_plan", "current", "current", "force_custom_plan", "force_generic_plan", "auto"} {
			p.measure(t, dsn, mode, pass, want)
		}
	}
}
