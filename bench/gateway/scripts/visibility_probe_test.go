package store

import (
	"context"
	"fmt"
	"reflect"
	"slices"
	"testing"
	"time"
)

// Restore the former per-row predicate in test-only copies of both methods.
const perRowMaterials = `FROM materials m
    WHERE m.workspace_id=$1 AND m.parent_material_id IS NULL
        AND m.assignment_id IS NULL AND m.trashed_at IS NULL
        AND workspace_item_visible(` + materialHiddenSQL + `, m.workspace_id, $2)`

func TestVisibilityCost(t *testing.T) {
	f := newStudyFixture(t, "arrivals")
	ctx := context.Background()
	viewer := newBlobTestUser(t, f.s, "arrival-viewer")
	editor := newBlobTestUser(t, f.s, "arrival-editor")
	if _, err := f.s.pool.Exec(ctx, `INSERT INTO workspace_members(workspace_id,user_id,role) VALUES($1,$2,'viewer'),($1,$3,'editor')`, f.ws.ID, viewer, editor); err != nil {
		t.Fatal(err)
	}
	f.quiz(t)
	f.set(t, [2]string{"q", "a"})
	size := 2
	for _, total := range []int{8, 80} {
		for size < total {
			_, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, Kind: "note", Title: fmt.Sprint("Note ", size), Content: materialTestContent(t, "text")})
			if err != nil {
				t.Fatal(err)
			}
			size++
		}
		for _, hidden := range []bool{false, true} {
			if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET hidden=($2 AND kind IN ('quiz','note')) WHERE workspace_id=$1`, f.ws.ID, hidden); err != nil {
				t.Fatal(err)
			}
			for _, actor := range []struct{ role, id string }{{"owner", f.user}, {"viewer", viewer}, {"editor", editor}} {
				lists := []func(context.Context, string, string) ([]MaterialRef, error){f.s.ListMaterialRefsPerRow, f.s.ListMaterialRefs}
				holds := []func(context.Context, string, string) (bool, bool, error){f.s.WorkspaceHoldsPerRow, f.s.WorkspaceHolds}
				want, err := lists[0](ctx, actor.id, f.ws.ID)
				if err != nil {
					t.Fatal(err)
				}
				q, c, err := holds[0](ctx, actor.id, f.ws.ID)
				if err != nil {
					t.Fatal(err)
				}
				var listTime, holdTime [2][]int64
				for _, v := range []int{0, 1, 1, 0} {
					for i := 0; i < 33; i++ {
						start := time.Now()
						rows, err := lists[v](ctx, actor.id, f.ws.ID)
						if i >= 3 {
							listTime[v] = append(listTime[v], time.Since(start).Microseconds())
						}
						if err != nil || !reflect.DeepEqual(rows, want) {
							t.Fatalf("list mismatch %s %v", actor.role, err)
						}
						start = time.Now()
						quiz, cards, err := holds[v](ctx, actor.id, f.ws.ID)
						if i >= 3 {
							holdTime[v] = append(holdTime[v], time.Since(start).Microseconds())
						}
						if err != nil || quiz != q || cards != c {
							t.Fatalf("holds mismatch %s %v", actor.role, err)
						}
					}
				}
				median := func(xs []int64) int64 { slices.Sort(xs); return xs[(len(xs)-1)/2] }
				fmt.Printf("visibility %d %t %s %d %d %d %d %d\n", size, hidden, actor.role, len(want), median(listTime[0]), median(listTime[1]), median(holdTime[0]), median(holdTime[1]))
			}
		}
	}
}
