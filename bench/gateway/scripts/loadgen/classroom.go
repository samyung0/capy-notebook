package main

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
)

// classrooms.sql supplies one personal workspace for each thirty accounts.
// The assignment narrows what an actor chooses from the real API responses.
const classroomSize = 30

type classroom struct {
	First                                     int `json:"first_id"`
	Workspace, Note, Canvas, Quiz, Flashcards string
}

func readClassrooms(path string, from, users int) ([]classroom, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var rows []classroom
	if err := json.Unmarshal(raw, &rows); err != nil {
		return nil, err
	}
	if len(rows) == 0 || len(rows)*classroomSize != users {
		return nil, fmt.Errorf("%d classrooms cannot accommodate %d users in groups of %d", len(rows), users, classroomSize)
	}
	seen := map[string]bool{}
	for i, c := range rows {
		if c.First != from+i*classroomSize || c.Workspace == "" || seen[c.Workspace] ||
			c.Note == "" || c.Canvas == "" || c.Quiz == "" || c.Flashcards == "" {
			return nil, fmt.Errorf("invalid classroom %d for -from %d", i, from)
		}
		seen[c.Workspace] = true
	}
	return rows, nil
}

func (c *classroom) selectMaterials(sp *space) error {
	for _, target := range []struct {
		ids    *[]string
		wanted string
	}{
		{&sp.notes, c.Note}, {&sp.canvases, c.Canvas}, {&sp.quizzes, c.Quiz}, {&sp.decks, c.Flashcards},
	} {
		if !slices.Contains(*target.ids, target.wanted) {
			return fmt.Errorf("classroom material %s missing from %s", target.wanted, sp.id)
		}
		*target.ids = []string{target.wanted}
	}
	return nil
}
