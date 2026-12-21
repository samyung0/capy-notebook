package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestReadClassrooms(t *testing.T) {
	p := filepath.Join(t.TempDir(), "class.json")
	if err := os.WriteFile(p, []byte(`[{"first_id":30,"workspace":"w","canvas":"c","quiz":"q","note":"n","flashcards":"f"}]`), 0600); err != nil {
		t.Fatal(err)
	}
	rows, err := readClassrooms(p, 30, 30)
	if err != nil {
		t.Fatal(err)
	}
	sp := space{id: "w", notes: []string{"private", "n"}, quizzes: []string{"q"}, decks: []string{"f"}, canvases: []string{"c"}}
	if err := rows[0].selectMaterials(&sp); err != nil || len(sp.notes) != 1 || sp.notes[0] != "n" {
		t.Fatalf("selection: %+v %v", sp, err)
	}
	sp.canvases = nil
	if err := rows[0].selectMaterials(&sp); err == nil {
		t.Fatal("missing access to assigned canvas")
	}
	if _, err := readClassrooms(p, 0, 30); err == nil {
		t.Fatal("group starts at wrong account")
	}
}
