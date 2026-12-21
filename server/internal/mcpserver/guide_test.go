package mcpserver

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

// get_guide answers each topic's page with its limits filled in from the code
// (Epo 2026-12-05); a capy:read token reads it.
func TestGuidesAnswerEachTopic(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:read"}))

	for topic, holds := range map[string][]string{
		"films":      {"github.com/samyung0/cmv-manim", "cmv-manimgx validate", "backFilm", "materialId", "save_questions"},
		"notes":      {"html-embed", "at most 10 HTML embeds", "64 KB", `"format":"html"`, "at most 20 table views", "whole pixels, 120 to 1200", "up to 100, each with an id"},
		"quizzes":    {"at most 150 parts in all"},
		"flashcards": {"at most 200 characters, a back 1000"},
		"uploads":    {"at most 5 million pixels", "model3d", "CAPY3D01", "getView()"},
		// The canvas pages' keys and limits come from the board catalog.
		"canvas":          {"up to 50 ops", "up to 4 MiB of saved state", "missing_images"},
		"canvas-shapes":   {"`shapeType` (\"rect\" | \"ellipse\"", "`source` (required, end)"},
		"canvas-math":     {"elements: up to 100", `"arrow":"both"`, `"leader": true`, "arcs", "ppuY", "hideNumbers", "labelOffset", "fillRange", "examGrid", "examBars", "positions", "mixed boundary", "divisions", "stemLeaf", "frequencyPolygon", "cumulativeFrequency", "frequencies", "box plot", "fillTo", "hatch", "parallel", "`ppu` (required, number above 0)", "up to 24 characters", "Capy supplies the other required lists empty"},
		"canvas-cards":    {"`1f600` 😀, `1f602` 😂", "`materialId` (required, string)", "`blocks` (list of blocks)"},
		"canvas-mindmaps": {"`nodes` (required, list of nodes)", "`layoutType` (0 | 1 | 2, default `0`)"},
		"canvas-geometry": {"triangularPyramid", "rectangularPyramid", `"kind":"surface"`, "24 distinct points", "24 faces", `"kind":"foot"`, `"kind":"bisector"`, `"kind":"divide"`, "Up to 100 marks a shape type", `"style": "auto"`, `"style": "dotted"`, "`form` (required, list of parts)", "At most 4 parts",
			`"id": "name-p1-cuboid-3"`, `"at": {"part": 0, "corner": 3}`,
			"`hiddenEdges` (\"dashed\" | \"hidden\" | \"shown\", default `\"dashed\"`)"},
		// What a question's canvas holds comes from the catalog's boards.
		"question-canvases": {"16 picture placements", "10 MiB total", "up to 50 a canvas and 6 canvases a call", "holds chart, connector, formula, group, image, note, plane, shape, solid, statistics and text records. It holds no link, material, mindmap or picture."},
	} {
		res := callTool(t, session, "get_guide", map[string]any{"topic": topic})
		var out getGuideOut
		if res.IsError || json.Unmarshal([]byte(resultText(res)), &out) != nil {
			t.Fatalf("%s: %+v", topic, res.Content)
		}
		for _, text := range holds {
			if out.Topic != topic || !strings.Contains(out.Guide, text) || strings.Contains(out.Guide, "{{") {
				t.Errorf("%s guide lacks %q:\n%s", topic, text, out.Guide)
			}
		}
	}
}

// block_id selects content in blocks or HTML format.
func TestFetchBlockIDNeedsBlocksOrHTMLContent(t *testing.T) {
	st := &fakeStore{accounts: map[string]string{"user_mcp": ""}}
	k := newTestKeys(t)
	srv := httptest.NewServer(New(Options{Background: inline, Config: testConfig, Store: st, App: testApp(), fetch: k.fetch}))
	t.Cleanup(srv.Close)
	session := connect(t, srv.URL+"/mcp", k.mcpToken(t, map[string]any{"scope": "capy:read"}))
	for _, args := range []map[string]any{
		{"id": "m_1", "block_id": "b1", "format": "plate"},
		{"id": "m_1", "block_id": "b1", "part": "comments"},
		{"id": "m_1", "block_id": "b1", "format": "html", "part": "comments"},
	} {
		res := callTool(t, session, "fetch", args)
		if !res.IsError || !strings.Contains(resultText(res), "block_id needs part content and format blocks or html") {
			t.Errorf("%v: %+v", args, res.Content)
		}
	}
}
