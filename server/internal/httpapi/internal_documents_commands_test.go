package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// replace_block converts its markdown like insert_markdown and keeps the
// block it replaces and the text that block must still read.
func TestReplaceBlockConvertsItsMarkdown(t *testing.T) {
	converted := []any{map[string]any{"id": "n1", "type": "h2", "children": []any{map[string]any{"text": "Mean"}}}}
	commands, err := normalizeMaterialCommands("note", []json.RawMessage{json.RawMessage(
		`{"type":"replace_block","block_id":"b1","expected_text":"Average","markdown":"## Mean"}`,
	)}, func(i int, markdown string) ([]any, error) {
		if i != 0 || markdown != "## Mean" {
			t.Fatalf("converted command %d %q", i, markdown)
		}
		return converted, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	var command struct {
		Type         string           `json:"type"`
		BlockID      string           `json:"blockId"`
		ExpectedText string           `json:"expectedText"`
		Blocks       []map[string]any `json:"blocks"`
	}
	if err := json.Unmarshal(commands[0], &command); err != nil {
		t.Fatal(err)
	}
	if command.Type != "replace_block" || command.BlockID != "b1" || command.ExpectedText != "Average" ||
		len(command.Blocks) != 1 || command.Blocks[0]["id"] != "n1" {
		t.Fatalf("normalized = %+v", command)
	}
	if _, err := normalizeMaterialCommands("quiz", []json.RawMessage{json.RawMessage(
		`{"type":"replace_block","block_id":"b1","expected_text":"x","markdown":"y"}`,
	)}, nil); err == nil {
		t.Fatal("replace_block accepted on a quiz")
	}
}

// update_block (MCP, Epo 2026-12-05) reaches the collaboration server as
// sent, its block and removals for it to merge; only a note takes it.
func TestUpdateBlockPassesItsChangeThrough(t *testing.T) {
	sent := `{"type":"update_block","block_id":"tv","block":{"rows":[{"id":"r1","c":null}]},"remove":{"views":["v2"]}}`
	commands, err := normalizeMaterialCommands("note", []json.RawMessage{json.RawMessage(sent)}, nil)
	if err != nil {
		t.Fatal(err)
	}
	want := `{"block":{"rows":[{"c":null,"id":"r1"}]},"blockId":"tv","remove":{"views":["v2"]},"type":"update_block"}`
	if string(commands[0]) != want {
		t.Fatalf("normalized = %s", commands[0])
	}
	for _, kind := range []string{"quiz", "diagram"} {
		_, err := normalizeMaterialCommands(kind, []json.RawMessage{json.RawMessage(sent)}, nil)
		var refused *store.EditRefusal
		if !errors.As(err, &refused) || refused.Code != agenttools.ErrUnsupportedOperation {
			t.Fatalf("%s: %v", kind, err)
		}
	}
}

// A mindmap's or diagram's Mermaid block changes through replace_block, as a
// note's does; set_mermaid is gone and nothing else edits them (Epo
// 2026-10-21). The converted markdown must be that one mermaid block: a
// paragraph, a second fence or a figure beside it would be stored where the
// diagram's editor draws nothing (review r1 M1).
func TestADiagramTakesReplaceBlockOnly(t *testing.T) {
	mermaid := func(id string) map[string]any {
		return map[string]any{"id": id, "type": "mermaid", "source": "flowchart LR\n  A --> B",
			"children": []any{map[string]any{"type": "mermaid_caption", "children": []any{map[string]any{"text": ""}}}}}
	}
	// What the collaboration service's converter returns for each markdown.
	converted := map[string][]any{
		"fence":           {mermaid("m2")},
		"fence+paragraph": {mermaid("m2"), map[string]any{"id": "p1", "type": "p", "children": []any{map[string]any{"text": "Notes"}}}},
		"two fences":      {mermaid("m2"), mermaid("m3")},
		"figure":          {map[string]any{"id": "f1", "type": "img", "assetId": "figure:fig_1", "children": []any{map[string]any{"text": ""}}}},
	}
	convert := func(_ int, markdown string) ([]any, error) { return converted[markdown], nil }
	replace := func(markdown string) json.RawMessage {
		return json.RawMessage(`{"type":"replace_block","block_id":"m1","expected_text":"","markdown":"` + markdown + `"}`)
	}
	for _, kind := range []string{"mindmap", "diagram"} {
		if _, err := normalizeMaterialCommands(kind, []json.RawMessage{replace("fence")}, convert); err != nil {
			t.Fatalf("%s replace_block: %v", kind, err)
		}
		for _, markdown := range []string{"fence+paragraph", "two fences", "figure"} {
			_, err := normalizeMaterialCommands(kind, []json.RawMessage{replace(markdown)}, convert)
			var refused *store.EditRefusal
			if !errors.As(err, &refused) || refused.Code != agenttools.ErrInvalidInput ||
				refused.Message != "replace_block on a "+kind+" takes one ```mermaid fence and nothing else" {
				t.Fatalf("%s %s: %v", kind, markdown, err)
			}
		}
		for _, command := range []string{
			`{"type":"set_mermaid","expected_source":"a","source":"b"}`,
			`{"type":"insert_markdown","after_block_id":null,"markdown":"x"}`,
			`{"type":"remove_block","block_id":"m1","expected_text":""}`,
		} {
			_, err := normalizeMaterialCommands(kind, []json.RawMessage{json.RawMessage(command)}, convert)
			var refused *store.EditRefusal
			if !errors.As(err, &refused) || refused.Code != agenttools.ErrUnsupportedOperation {
				t.Fatalf("%s %.30s: %v", kind, command, err)
			}
		}
	}
	// A note takes the same blocks.
	if _, err := normalizeMaterialCommands("note", []json.RawMessage{replace("fence+paragraph")}, convert); err != nil {
		t.Fatalf("note replace_block: %v", err)
	}
	if got := materialOperations("diagram"); len(got) != 1 || got[0] != "replace_block" {
		t.Fatalf("diagram operations = %v", got)
	}
}

// The agent's card commands refuse an over-long front or back with a clear
// message before any document is built (security regression: a stored set
// Go cannot project breaks the material for everyone). A new card stops at
// the caps; a replaced side at twice them, as a merge may leave the card past
// a cap (the collaboration server compares it with what the card held).
func TestCardCommandsRefuseOverLongText(t *testing.T) {
	long := func(n int) string { return strings.Repeat("é", n+1) }
	cases := []struct{ command, message string }{
		{`{"type":"add_card","front":"` + long(materialdoc.MaxCardFrontRunes) + `","back":"b"}`, "add_card: a flashcard front holds at most 200 characters"},
		{`{"type":"add_card","front":"f","back":"` + long(materialdoc.MaxCardBackRunes) + `"}`, "add_card: a flashcard back holds at most 1000 characters"},
		{`{"type":"replace_card","card_id":"c1","back":"` + long(2*materialdoc.MaxCardBackRunes) + `","expected_back":"b"}`, "replace_card: a flashcard back holds at most 2000 characters"},
	}
	for _, tc := range cases {
		_, err := normalizeMaterialCommands("flashcards", []json.RawMessage{json.RawMessage(tc.command)}, nil)
		var refused *store.EditRefusal
		if !errors.As(err, &refused) || refused.Code != agenttools.ErrInvalidInput || refused.Message != tc.message {
			t.Fatalf("%.40s: %v", tc.command, err)
		}
	}
	if _, err := normalizeMaterialCommands("flashcards", []json.RawMessage{json.RawMessage(
		`{"type":"add_card","front":"` + strings.Repeat("é", materialdoc.MaxCardFrontRunes) + `","back":"` + strings.Repeat("é", materialdoc.MaxCardBackRunes) + `"}`,
	)}, nil); err != nil {
		t.Fatalf("a card at the caps: %v", err)
	}
	// A merged 250-character front cut to 240.
	if _, err := normalizeMaterialCommands("flashcards", []json.RawMessage{json.RawMessage(
		`{"type":"replace_card","card_id":"c1","front":"` + strings.Repeat("é", 240) + `","expected_front":"` + strings.Repeat("é", 250) + `"}`,
	)}, nil); err != nil {
		t.Fatalf("a merged front cut back: %v", err)
	}
}

// replace_card sends only the sides it replaces, each with what it expects
// there, so the collaboration server keeps the other side and the image as
// the live set holds them (Epo 2026-10-21: the stored set may lag typing);
// a side sent without its expectation is refused.
func TestReplaceCardSendsOnlyItsSidesWithTheirExpectations(t *testing.T) {
	commands, err := normalizeMaterialCommands("flashcards", []json.RawMessage{json.RawMessage(
		`{"type":"replace_card","card_id":"c1","back":"Water moves to the higher solute side","expected_back":"old"}`,
	)}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var command map[string]any
	if err := json.Unmarshal(commands[0], &command); err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"type": "replace_card", "cardId": "c1", "front": nil, "expectedFront": nil,
		"back": "Water moves to the higher solute side", "expectedBack": "old",
	}
	if fmt.Sprint(command) != fmt.Sprint(want) {
		t.Fatalf("normalized = %v, want %v", command, want)
	}
	for side, raw := range map[string]string{
		"front": `{"type":"replace_card","card_id":"c1","front":"f"}`,
		"back":  `{"type":"replace_card","card_id":"c1","back":"b","expected_front":"f"}`,
	} {
		_, err := normalizeMaterialCommands("flashcards", []json.RawMessage{json.RawMessage(raw)}, nil)
		var refused *store.EditRefusal
		if !errors.As(err, &refused) || refused.Code != agenttools.ErrInvalidInput ||
			refused.Message != "replace_card: send expected_"+side+" with "+side {
			t.Fatalf("%s without its expectation: %v", side, err)
		}
	}
}

// MCP's card pictures (Epo 2026-12-05, back 2026-12-18): add_card's go on the
// new card, replace_card's are sent as the room takes them, "" for null.
func TestCardCommandsCarryTheirImage(t *testing.T) {
	commands, err := normalizeMaterialCommands("flashcards", []json.RawMessage{
		json.RawMessage(`{"type":"add_card","card_id":"c2","front":"Cell","back":"Unit","image":"ea_1","back_image":"ea_2"}`),
		json.RawMessage(`{"type":"replace_card","card_id":"c1","image":null,"back_image":"ea_3"}`),
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var add, replace map[string]any
	if err := json.Unmarshal(commands[0], &add); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(commands[1], &replace); err != nil {
		t.Fatal(err)
	}
	node, _ := add["node"].(map[string]any)
	image, _ := node["image"].(map[string]any)
	back, _ := node["backImage"].(map[string]any)
	if image["assetId"] != "ea_1" || back["assetId"] != "ea_2" {
		t.Fatalf("added card = %v", add)
	}
	if image, ok := replace["image"]; !ok || image != "" || replace["backImage"] != "ea_3" {
		t.Fatalf("replace = %v", replace)
	}
}

// Converted note blocks the document check refuses reach the model as an
// invalid_input refusal naming the rule, not an unmapped 500 it reads as an
// unknown outcome; a refusal already typed passes through.
func TestNoteEditDocumentErrorsAreRefusals(t *testing.T) {
	var typed *store.EditRefusal
	err := documentRefusal(fmt.Errorf("%w: a note cannot hold a slide block", materialdoc.ErrInvalid))
	if !errors.As(err, &typed) || typed.Code != agenttools.ErrInvalidInput ||
		typed.Message != "invalid material document: a note cannot hold a slide block" {
		t.Fatalf("err = %#v", err)
	}
	stale := refusal(agenttools.ErrStaleTarget, "changed")
	if got := documentRefusal(stale); got != stale {
		t.Fatalf("a typed refusal was rewrapped: %v", got)
	}
}

// An add_card naming its id keeps it (MCP's save_flashcards, whose ids derive
// from its call); one naming none, the chat's, gets a minted id.
func TestAddCardKeepsTheIdItNames(t *testing.T) {
	commands, err := normalizeMaterialCommands("flashcards", []json.RawMessage{
		json.RawMessage(`{"type":"add_card","card_id":"c_0123456789","front":"Osmosis","back":"Water moves","after_card_id":null}`),
		json.RawMessage(`{"type":"add_card","front":"Diffusion","back":"Particles spread","after_card_id":"c_0123456789"}`),
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var named, minted struct {
		AfterNodeID *string        `json:"afterNodeId"`
		Node        map[string]any `json:"node"`
	}
	if json.Unmarshal(commands[0], &named) != nil || json.Unmarshal(commands[1], &minted) != nil {
		t.Fatalf("normalized %s", commands)
	}
	id, _ := minted.Node["id"].(string)
	if named.Node["id"] != "c_0123456789" || named.AfterNodeID != nil ||
		!strings.HasPrefix(id, "c_") || id == "c_0123456789" || *minted.AfterNodeID != "c_0123456789" {
		t.Fatalf("named %+v, minted %+v", named, minted)
	}
}
