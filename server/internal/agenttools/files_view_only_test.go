package agenttools

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/testdb"
)

var officeTools = []string{"inspect_office_document", "edit_office_document"}

// contractTools marshals the contract as gen:openapi does and lists its tools.
func contractTools(t *testing.T) []Definition {
	t.Helper()
	out, err := Marshal([]byte(`{"commands":50,"shapeText":{"paragraphs":7,"characters":1234},` +
		`"formats":{"pptx":[{"count":"slides added","limit":20,"commands":["add_slide"]}]}}`))
	if err != nil {
		t.Fatal(err)
	}
	var contract Contract
	if err := json.Unmarshal(out, &contract); err != nil {
		t.Fatal(err)
	}
	return contract.Tools
}

// The Office tools are not offered while files are view-only: neither
// edit_office_document (Q854 A) nor inspect_office_document (Epo 2026-12-11),
// so no Office engine runs. Each is neither a definition nor in the generated
// contract; the reading tools, edit_document (materials) and the deck tools
// stay, and capture_page names no Office read.
func TestOfficeToolsAreNotOffered(t *testing.T) {
	testdb.SkipWhileFilesEditable(t)
	for _, name := range officeTools {
		if Lookup(name) != nil {
			t.Fatalf("%s is defined", name)
		}
	}
	for _, name := range []string{"search_workspace", "read_document", "capture_page", "inspect_document",
		"edit_document", "create_deck", "write_slide"} {
		if Lookup(name) == nil {
			t.Fatalf("%s is missing", name)
		}
	}
	for _, def := range contractTools(t) {
		if slices.Contains(officeTools, def.Name) {
			t.Fatalf("the contract offers %s", def.Name)
		}
		if strings.Contains(def.Description, "inspect_office_document") {
			t.Fatalf("%s's description names inspect_office_document", def.Name)
		}
	}
}

// With files editable both Office tools are definitions and in the contract.
func TestOfficeToolsAreOfferedWhileFilesAreEditable(t *testing.T) {
	testdb.SkipWhileFilesViewOnly(t)
	var names []string
	for _, def := range contractTools(t) {
		names = append(names, def.Name)
	}
	for _, name := range officeTools {
		if Lookup(name) == nil || !slices.Contains(names, name) {
			t.Fatalf("%s is not offered: %v", name, names)
		}
	}
}
