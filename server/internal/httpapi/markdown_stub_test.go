package httpapi_test

import (
	"encoding/json"
	"net/http"
	"strings"
)

// withConverter stands in for the collaboration service's markdown converter
// in front of next. It answers each of an edit's sources in order, as the
// real converter does: each blank-line-separated block becomes a paragraph, a
// ```quiz or ```flashcards fence whose body is JSON becomes a pending
// reference with its draft (one whose body is not is that source's
// refusal), and `![caption](figure:<id>)` or `![caption](asset:<id>)`
// becomes an image whose assetId is the reference.
func withConverter(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/markdown/convert" {
			next.ServeHTTP(w, r)
			return
		}
		var in struct {
			Markdown []string `json:"markdown"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		answers := make([]map[string]any, len(in.Markdown))
		for i, source := range in.Markdown {
			answers[i] = convertStub(source)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(answers)
	})
}

func convertStub(markdown string) map[string]any {
	value := []map[string]any{}
	embedded := []map[string]any{}
	for i, block := range strings.Split(markdown, "\n\n") {
		kind, body, fenced := strings.Cut(strings.TrimPrefix(block, "```"), "\n")
		if strings.HasPrefix(block, "```") && fenced && (kind == "quiz" || kind == "flashcards") {
			body = strings.TrimSuffix(strings.TrimSpace(body), "```")
			draft := map[string]any{"kind": kind}
			if err := json.Unmarshal([]byte(body), &draft); err != nil {
				return map[string]any{"refused": "fence is not YAML"}
			}
			draft["kind"] = kind
			embedded = append(embedded, draft)
			value = append(value, map[string]any{
				"type": "material_ref", "id": "ref_" + string(rune('a'+i)), "materialId": "",
				"refKind": kind, "pending": body, "children": []any{map[string]any{"text": ""}},
			})
			continue
		}
		if caption, ref, ok := strings.Cut(strings.TrimPrefix(block, "!["), "]("); ok && strings.HasPrefix(block, "![") &&
			(strings.HasPrefix(ref, "figure:") || strings.HasPrefix(ref, "asset:")) {
			value = append(value, map[string]any{
				"type": "img", "id": "block_" + string(rune('a'+i)), "assetId": strings.TrimSuffix(ref, ")"),
				"caption": []any{map[string]any{"text": caption}}, "children": []any{map[string]any{"text": ""}},
			})
			continue
		}
		value = append(value, map[string]any{
			"type": "p", "id": "block_" + string(rune('a'+i)), "children": []any{map[string]any{"text": block}},
		})
	}
	return map[string]any{
		"document": map[string]any{"schemaVersion": 1, "value": value},
		"embedded": embedded,
	}
}
