package httpapi

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// A note command sent to a quiz is refused with the commands a quiz supports,
// as its inspection lists them (Epo 2026-10-21).
func TestKindRefusalNamesTheQuizCommands(t *testing.T) {
	_, err := normalizeMaterialCommands("quiz", []json.RawMessage{json.RawMessage(
		`{"type":"replace_text","target_id":"b1","expected_text":"old","text":"new"}`)}, nil)
	var refused *store.EditRefusal
	if !errors.As(err, &refused) || refused.Code != agenttools.ErrUnsupportedOperation ||
		!strings.Contains(refused.Message, "supported: "+strings.Join(materialOperations("quiz"), ", ")) ||
		!strings.Contains(refused.Message, "remove_question") || !strings.Contains(refused.Message, "add_questions") {
		t.Fatalf("refusal = %v", err)
	}
}

// A question the check refuses is named once, as the check words it, with
// the question it is about.
func TestInvalidQuestionRefusalSaysItOnce(t *testing.T) {
	_, err := normalizeMaterialCommands("quiz", []json.RawMessage{json.RawMessage(`{"type":"add_question","question":{"id":"q1","stem":[],` +
		`"parts":[{"id":"p1","blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],` +
		`"layout":"paper","labels":"letters","tags":["cells"]}}`)}, nil)
	var refused *store.EditRefusal
	if !errors.As(err, &refused) || refused.Code != agenttools.ErrInvalidInput || refused.Message != "invalid question: question q1: unexpected field tags" {
		t.Fatalf("refusal = %v", err)
	}
}

func TestQuizQuestionCommandPreservesTargetIdentity(t *testing.T) {
	for _, kind := range []string{"replace_question", "remove_question"} {
		_, err := normalizeMaterialCommands("quiz", []json.RawMessage{json.RawMessage(`{"type":"` + kind + `","question_id":""}`)}, nil)
		if err == nil {
			t.Fatalf("%s accepted missing target", kind)
		}
	}
	commands, err := normalizeMaterialCommands("quiz", []json.RawMessage{json.RawMessage(`{"type":"replace_question","question_id":"existing","question":{"id":"model-id","stem":[],"parts":[{"id":"part1","blocks":[{"type":"text","text":"True?"}],"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}],"layout":"paper","labels":"letters"}}`)}, nil)
	if err != nil {
		t.Fatal(err)
	}
	var command struct {
		NodeID string         `json:"nodeId"`
		Node   map[string]any `json:"node"`
	}
	if err := json.Unmarshal(commands[0], &command); err != nil {
		t.Fatal(err)
	}
	if command.NodeID != "existing" || command.Node["id"] != "existing" || command.Node["question"].(map[string]any)["id"] != "existing" {
		t.Fatalf("question identity changed: %#v", command)
	}
}

// A curate turn writes a material in several edits, so the second edit's books
// are appended to the record the creation stored rather than replacing it. The
// gateway merges and revalidates, then hands the authority the record it
// commits with the content.
