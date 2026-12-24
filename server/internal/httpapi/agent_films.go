package httpapi

import (
	"bytes"
	"context"
	"encoding/json"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Validate the actual blocks going to storage or the live room, including
// questions inside a note's quiz fences. Only inspect a write that links a film.
// material is the one written, "" for a new one. The films checked are answered,
// for a live room's edit to link them (store.LinkFilms).
func (a *api) checkAgentFilms(ctx context.Context, user, material string, cards []materialdoc.Card, embedded []store.EmbeddedDraft, documents ...json.RawMessage) ([]string, error) {
	ids := map[string]bool{}
	for _, card := range cards {
		for _, f := range []*materialdoc.CardFilm{card.Film, card.BackFilm} {
			if f != nil {
				ids[f.FileID] = true
			}
		}
	}
	for _, draft := range embedded {
		documents = append(documents, draft.Questions)
	}
	for _, raw := range documents {
		if len(raw) == 0 || (!bytes.Contains(raw, []byte(`"film"`)) && !bytes.Contains(raw, []byte(`"backFilm"`)) && !bytes.Contains(raw, []byte(`\u`))) {
			continue
		}
		var v any
		if err := json.Unmarshal(raw, &v); err != nil {
			return nil, refusal(agenttools.ErrInvalidInput, "invalid film document")
		}
		collectFilmIDs(v, ids)
	}
	if len(ids) == 0 {
		return nil, nil
	}
	files := make([]string, 0, len(ids))
	for id := range ids {
		files = append(files, id)
	}
	ok, err := a.s.CanLinkFilms(ctx, user, material, files)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, refusal(agenttools.ErrInvalidInput, "use ready Manim films the user uploaded, or ones in a workspace they own or edit")
	}
	return files, nil
}

func collectFilmIDs(v any, ids map[string]bool) {
	switch node := v.(type) {
	case []any:
		for _, child := range node {
			collectFilmIDs(child, ids)
		}
	case map[string]any:
		if node["type"] == "film" {
			if id, ok := node["fileId"].(string); ok {
				ids[id] = true
			}
		}
		for key, child := range node {
			if key == "film" || key == "backFilm" {
				switch f := child.(type) {
				case string:
					if f != "" {
						ids[f] = true
					}
				case map[string]any:
					if id, ok := f["fileId"].(string); ok {
						ids[id] = true
					}
				}
			}
			collectFilmIDs(child, ids)
		}
	}
}
