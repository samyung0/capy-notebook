package httpapi

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

type todoOutput struct {
	Body store.TodoList
}

type todoDoneInput struct {
	Dir    string `query:"dir" enum:"asc,desc" default:"desc"`
	Type   string `query:"type" doc:"Comma-separated: quiz, task"`
	Cursor string `query:"cursor" doc:"Opaque cursor from the previous page"`
}

type todoDoneOutput struct {
	Body store.TodoDonePage
}

type todoHideInput struct {
	Body struct {
		IDs []string `json:"ids" minItems:"1" maxItems:"200" doc:"Assignment ids to take off the caller's Done tab"`
	}
}

// todoDonePage is the Done tab's page size.
const todoDonePage = 30

func (a *api) registerTodo(api huma.API) {
	reg(api, http.MethodGet, "/api/todo", "getTodo", "Assignments", "The To do page: what each of the caller's classes holds for them", http.StatusOK, a.getTodo)
	reg(api, http.MethodPost, "/api/todo/done/hide", "hideTodoDone", "Assignments", "Take rows off the caller's Done tab, changing nothing else", http.StatusNoContent, a.hideTodoDone)
	reg(api, http.MethodGet, "/api/todo/done", "getTodoDone", "Assignments", "The To do page's Done tab: what was given to the caller that they finished or that closed, a page at a time", http.StatusOK, a.getTodoDone)
}

func (a *api) getTodo(ctx context.Context, _ *struct{}) (*todoOutput, error) {
	res, err := a.s.ListTodo(ctx, userID(ctx), time.Now())
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signTodoIcons(ctx, res.Workspaces); err != nil {
		return nil, err
	}
	return &todoOutput{Body: res}, nil
}

// signTodoIcons signs the classes' custom icons.
func (a *api) signTodoIcons(ctx context.Context, classes []store.TodoWorkspace) error {
	icons := make([]iconLink, len(classes))
	for i := range classes {
		icons[i] = iconLink{classes[i].IconAsset, &classes[i].IconImageURL}
	}
	return a.signIcons(ctx, icons)
}

func (a *api) getTodoDone(ctx context.Context, in *todoDoneInput) (*todoDoneOutput, error) {
	offset := 0
	if in.Cursor != "" {
		n, err := strconv.Atoi(in.Cursor)
		if err != nil || n < 0 {
			return nil, hErr(store.ErrInvalidCursor)
		}
		offset = n
	}
	var kinds []string
	for _, t := range commaValues(in.Type) {
		switch t {
		case "quiz":
			kinds = append(kinds, store.AssignmentMarked)
		case "task":
			kinds = append(kinds, store.AssignmentUnmarked)
		default:
			return nil, huma.Error422UnprocessableEntity("type is quiz or task")
		}
	}
	res, err := a.s.ListTodoDone(ctx, userID(ctx), time.Now(), store.TodoDoneParams{
		Ascending: in.Dir == "asc", Kinds: kinds,
		Offset: offset, Limit: todoDonePage,
	})
	if err != nil {
		return nil, hErr(err)
	}
	if err := a.signTodoIcons(ctx, res.Workspaces); err != nil {
		return nil, err
	}
	return &todoDoneOutput{Body: res}, nil
}

func (a *api) hideTodoDone(ctx context.Context, in *todoHideInput) (*Empty, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	if err := a.s.HideTodoDone(ctx, userID(ctx), in.Body.IDs, time.Now()); err != nil {
		return nil, hErr(err)
	}
	// The caller's other tabs and devices.
	a.publishTodo(ctx, userID(ctx))
	return &Empty{}, nil
}
