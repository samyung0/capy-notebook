package mcpserver

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/store"
)

// explore lists Explore's page (todo-question-banks-mcp.md §3.6, decision 5):
// what accounts share with every signed-in account, over GET /api/explore as
// the user. It logs nothing (decision 13): a row would name the user's agent
// in a stranger's public workspace. The server has no Explore flag, so it
// answers while the app's page is off (decision 12).

type exploreIn struct {
	Kind   string `json:"kind"`
	Query  string `json:"query,omitempty"`
	Sort   string `json:"sort,omitempty"`
	Author string `json:"author,omitempty"`
	Limit  int    `json:"limit,omitempty"`
	Cursor string `json:"cursor,omitempty"`
}

type exploreOut struct {
	Items      []exploreRow         `json:"items"`
	Counts     *store.ExploreCounts `json:"counts,omitempty" jsonschema:"With query: the hits of every kind"`
	NextCursor string               `json:"next_cursor,omitempty" jsonschema:"Pass as cursor, with the same arguments, for the rest"`
}

type exploreRow struct {
	ID            string            `json:"id"`
	Kind          string            `json:"kind" jsonschema:"workspace, bank, quiz or flashcards"`
	Name          string            `json:"name"`
	Author        bankOwnerRef      `json:"author"`
	ByYou         bool              `json:"by_you" jsonschema:"The user shared it"`
	CreatedAt     time.Time         `json:"created_at"`
	UpdatedAt     time.Time         `json:"updated_at"`
	URL           string            `json:"url"`
	FileCount     *int              `json:"file_count,omitempty" jsonschema:"Workspaces: the files a visitor sees"`
	Description   string            `json:"description,omitempty" jsonschema:"Banks"`
	QuestionCount *int              `json:"question_count,omitempty" jsonschema:"Banks and quizzes"`
	CardCount     *int              `json:"card_count,omitempty" jsonschema:"Flashcard sets"`
	WorkspaceID   string            `json:"workspace_id,omitempty" jsonschema:"A quiz or flashcard set inside a public workspace"`
	FirstQuestion *exploreFirstQuiz `json:"first_question,omitempty" jsonschema:"Quizzes: the first question's first part, without answers"`
	FirstCard     *exploreFirstCard `json:"first_card,omitempty" jsonschema:"Flashcard sets: the first card's front"`
}

// exploreFirstQuiz is a quiz preview's first question (materialdoc
// questionPreview), its keys snake_cased.
type exploreFirstQuiz struct {
	Type      string   `json:"type"`
	Stem      string   `json:"stem" jsonschema:"Cut to 200 characters; a gap reads [blank]"`
	Options   []string `json:"options,omitempty" jsonschema:"A choice question's first 4 options, each cut to 60 characters"`
	Prompts   []string `json:"prompts,omitempty" jsonschema:"A matching question's left-hand prompts"`
	ItemCount int      `json:"item_count,omitempty" jsonschema:"An ordering question's items"`
	HasChart  bool     `json:"has_chart,omitempty"`
}

type exploreFirstCard struct {
	Front    string `json:"front"`
	HasImage bool   `json:"has_image"`
}

func (t *tools) explore(ctx context.Context, c *call, in exploreIn) (exploreOut, error) {
	page, err := readCursor(in.Cursor, in.Limit, 0)
	if err != nil {
		return exploreOut{}, err
	}
	query := url.Values{"kind": {in.Kind}}
	for key, value := range map[string]string{"q": in.Query, "sort": in.Sort, "author": in.Author, "cursor": page.route} {
		if value != "" {
			query.Set(key, value)
		}
	}
	// Left out, the route's own default page (50) applies; a cut cursor
	// carries the limit its page was read with, 0 for that default.
	if page.limit != 0 {
		query.Set("limit", strconv.Itoa(page.limit))
	}
	var listed store.ExplorePage
	if err := t.get(ctx, c, "/api/explore", query, &listed); err != nil {
		return exploreOut{}, err
	}
	if page.shown > len(listed.Items) {
		return exploreOut{}, refusal("the cursor is not one this list gave")
	}
	rest := listed.Items[page.shown:]
	rows := make([]exploreRow, len(rest))
	for i, item := range rest {
		rows[i] = t.exploreRowOf(c, item)
	}
	out := exploreOut{Counts: listed.Counts}
	shown, _, err := pageRows(rows, "", resultBudget-size(out)-256, size)
	if err != nil {
		return exploreOut{}, err
	}
	out.Items = shown
	if len(shown) < len(rest) {
		out.NextCursor = cutCursor{route: page.route, shown: page.shown + len(shown), limit: page.limit}.String()
	} else {
		out.NextCursor = listed.NextCursor
	}
	return out, nil
}

// exploreRowOf is an Explore item as the tool lists it: without its cover,
// avatar, icon and a bank's newest question (browse_bank reads a bank whole),
// with its preview's first question or card.
func (t *tools) exploreRowOf(c *call, item store.ExploreItem) exploreRow {
	mine := item.Author.ID == c.userID
	row := exploreRow{
		ID: item.ID, Kind: string(item.Kind), Name: item.Name, Author: bankOwnerRef{ID: item.Author.ID, Name: item.Author.Name},
		ByYou: mine, CreatedAt: item.CreatedAt, UpdatedAt: item.UpdatedAt,
		FileCount: item.FileCount, Description: item.Description, QuestionCount: item.QuestionCount,
		CardCount: item.CardCount, WorkspaceID: item.WorkspaceID,
	}
	switch item.Kind {
	case store.ExploreWorkspace:
		row.URL = t.itemURL("workspaces", item.ID)
	case store.ExploreBank:
		row.URL = t.itemURL("question-banks", item.ID)
		row.Name = bankName(item.Name, item.IsDefault, mine, item.Author.Name)
	default:
		row.URL = t.itemURL("materials", item.ID)
		var preview struct {
			First json.RawMessage `json:"first"`
		}
		if len(item.Preview) > 0 && json.Unmarshal(item.Preview, &preview) == nil && len(preview.First) > 0 {
			if item.Kind == store.ExploreQuiz {
				var first struct {
					Type      string   `json:"type"`
					Stem      string   `json:"stem"`
					Options   []string `json:"options"`
					Prompts   []string `json:"prompts"`
					ItemCount int      `json:"itemCount"`
					HasChart  bool     `json:"hasChart"`
				}
				if json.Unmarshal(preview.First, &first) == nil {
					row.FirstQuestion = &exploreFirstQuiz{Type: first.Type, Stem: strings.ReplaceAll(first.Stem, "\u0001", "[blank]"),
						Options: first.Options, Prompts: first.Prompts, ItemCount: first.ItemCount, HasChart: first.HasChart}
				}
			} else {
				var first struct {
					Front    string `json:"front"`
					HasImage bool   `json:"hasImage"`
				}
				if json.Unmarshal(preview.First, &first) == nil {
					row.FirstCard = &exploreFirstCard{Front: first.Front, HasImage: first.HasImage}
				}
			}
		}
	}
	return row
}
