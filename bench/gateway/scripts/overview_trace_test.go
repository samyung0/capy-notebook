package store

import (
	"context"
	"fmt"
	"testing"
	"time"
)

// Scale the real study fixtures through the free workspace limit.
func TestOverviewTrace(t *testing.T) {
	s := openAccessTestStore(t)
	ctx := context.Background()
	for _, practised := range []bool{false, true} {
		user := newBlobTestUser(t, s, "overview_trace")
		for i := 1; i <= 10; i++ {
			ws, err := s.CreateWorkspace(ctx, user, WorkspaceCreate{Name: fmt.Sprint("Study ", i), Tags: []TagRef{}})
			if err != nil {
				t.Fatal(err)
			}
			f := studyFixture{s, user, ws}
			quiz := f.quiz(t)
			cards := f.set(t, [2]string{"a", "b"}, [2]string{"c", "d"})
			if err := s.RecordWorkspaceVisit(ctx, user, ws.ID); err != nil {
				t.Fatal(err)
			}
			if practised {
				checkQuiz(t, s, user, quiz.ID, []byte(studySnapshot), studyAnswers)
				f.rate(t, cards[0], 3)
			}
			if i != 1 && i != 2 && i != 5 && i != 10 {
				continue
			}
			fmt.Printf("fixture %t %d\n", practised, i)
			for range 13 {
				out, err := s.LearningOverview(ctx, user, time.Now())
				if err != nil || len(out.Workspaces) != i {
					t.Fatalf("got %d of %d workspaces: %v", len(out.Workspaces), i, err)
				}
			}
		}
	}
}
