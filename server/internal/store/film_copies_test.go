package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
)

// filmCopyFilm inserts a ready film file of size bytes in workspaceID ("" for
// none), paid by userID, with a thumbnail to copy.
func filmCopyFilm(t *testing.T, s *Store, workspaceID, userID, name string, size int64, hidden bool) string {
	t.Helper()
	id := uid("f")
	if _, err := s.pool.Exec(context.Background(), `INSERT INTO files
		(id, workspace_id, user_id, created_by, name, kind, status, size_bytes, blob_path, hidden, thumbnail_key)
		VALUES ($1,NULLIF($2,''),$3,$3,$4,'film','ready',$5,'films/'||$1,$6,'thumbs/'||$1||'/still.webp')`,
		id, workspaceID, userID, name, size, hidden); err != nil {
		t.Fatal(err)
	}
	return id
}

// filmCopyNote is a note of film blocks linking ids, in order.
func filmCopyNote(t *testing.T, ids ...string) string {
	t.Helper()
	value := []map[string]any{materialdoc.ParagraphNode("Watch")}
	for i, id := range ids {
		value = append(value, map[string]any{"type": materialdoc.FilmType, "id": "film_" + string(rune('a'+i)), "fileId": id,
			"children": []any{map[string]any{"text": ""}}})
	}
	raw, err := materialdoc.Marshal(materialdoc.Envelope{SchemaVersion: materialdoc.SchemaVersion, Value: value})
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

// filmCopyUsed is userID's storage meter, checked against the recount.
func filmCopyUsed(t *testing.T, s *Store, userID string) int64 {
	t.Helper()
	ctx := context.Background()
	usage, err := s.unlockedStorageUsage(ctx, s.pool, userID)
	if err != nil {
		t.Fatal(err)
	}
	var recount, reserved int64
	if err := s.pool.QueryRow(ctx, storageRecountSQL, userID).Scan(&recount, &reserved); err != nil {
		t.Fatal(err)
	}
	if usage.UsedBytes != recount {
		t.Fatalf("the meter reads %d, the recount %d", usage.UsedBytes, recount)
	}
	return usage.UsedBytes
}

// filmCopyRow is a film file's copy: where it sits, what it shares and whom
// it descends from.
type filmCopyRow struct {
	id, workspaceID, topicID, payer, name, blob string
	copiedFrom                                  []string
}

func filmCopyRows(t *testing.T, s *Store, where string, arg any) []filmCopyRow {
	t.Helper()
	rows, err := s.pool.Query(context.Background(), `SELECT id, COALESCE(workspace_id,''), COALESCE(topic_id,''),
		user_id, name, blob_path, copied_from FROM files WHERE kind='film' AND `+where+` ORDER BY added_at, id`, arg)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []filmCopyRow
	for rows.Next() {
		var r filmCopyRow
		if err := rows.Scan(&r.id, &r.workspaceID, &r.topicID, &r.payer, &r.name, &r.blob, &r.copiedFrom); err != nil {
			t.Fatal(err)
		}
		out = append(out, r)
	}
	return out
}

func filmCopyLinks(t *testing.T, content string) []string {
	t.Helper()
	ids, err := materialdoc.FilmFileIDs(content)
	if err != nil {
		t.Fatal(err)
	}
	return ids
}

// A single note clone (Epo 2026-12-22, "Files next to the copy") copies each
// film it links once, as a file in the copy's chapter on the same stored
// object, paid by the cloner and descended from the original; the copy links
// it. A film hidden from the cloner, a viewer, is dropped. Into the film's own
// workspace the link stays and nothing is copied; into No workspace the copy
// is the cloner's own file, and a copy from there into No workspace again
// keeps that link.
func TestNoteCloneCopiesItsFilms(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_film_copy_owner")
	cloner := newBlobTestUser(t, s, "u_film_copy_cloner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Films"})
	if err != nil {
		t.Fatal(err)
	}
	itemCloneMember(t, s, source.ID, cloner, "viewer")
	film := filmCopyFilm(t, s, source.ID, owner, "wave.cmv", 1000, false)
	hidden := filmCopyFilm(t, s, source.ID, owner, "answer.cmv", 10, true)
	note, err := s.CreateMaterial(ctx, Material{
		CreatedBy: owner, WorkspaceID: source.ID, WorkspaceName: source.Name, Kind: "note",
		Title: "Waves", Content: filmCopyNote(t, film, hidden, film),
	})
	if err != nil {
		t.Fatal(err)
	}
	target, err := s.CreateWorkspace(ctx, cloner, WorkspaceCreate{Name: "Mine"})
	if err != nil {
		t.Fatal(err)
	}
	topic, err := s.AddTopic(ctx, target.ID, cloner, "Week 1", "")
	if err != nil {
		t.Fatal(err)
	}

	before := filmCopyUsed(t, s, cloner)
	clone, thumbnails, err := s.CloneMaterial(ctx, cloner, note.ID, CloneTarget{WorkspaceID: target.ID, TopicID: &topic.ID, Name: "Copy"})
	if err != nil {
		t.Fatal(err)
	}
	copies := filmCopyRows(t, s, `workspace_id=$1`, target.ID)
	if len(copies) != 1 {
		t.Fatalf("film copies = %+v, want one", copies)
	}
	c := copies[0]
	if c.id == film || c.topicID != topic.ID || c.payer != cloner || c.name != "wave.cmv" || c.blob != "films/"+film ||
		!slices.Equal(c.copiedFrom, []string{film}) {
		t.Fatalf("film copy = %+v", c)
	}
	if links := filmCopyLinks(t, clone.Content); !slices.Equal(links, []string{c.id}) {
		t.Fatalf("copy links %v, want only %s", links, c.id)
	}
	if len(thumbnails) != 1 || thumbnails[0].FileID != c.id || thumbnails[0].From != "thumbs/"+film+"/still.webp" {
		t.Fatalf("thumbnail copies = %+v", thumbnails)
	}
	var noteBytes int64
	if err := s.pool.QueryRow(ctx, `SELECT size_bytes + thumbnail_bytes FROM materials WHERE id=$1`, clone.ID).Scan(&noteBytes); err != nil {
		t.Fatal(err)
	}
	if grew := filmCopyUsed(t, s, cloner) - before; grew != 1000+noteBytes {
		t.Fatalf("the cloner's storage grew %d, want the film's 1000 and the note's %d", grew, noteBytes)
	}

	// The owner's copy into the films' own workspace keeps both links.
	again, _, err := s.CloneMaterial(ctx, owner, note.ID, CloneTarget{WorkspaceID: source.ID, Name: "Again"})
	if err != nil {
		t.Fatal(err)
	}
	if links := filmCopyLinks(t, again.Content); !slices.Equal(links, []string{film, hidden}) {
		t.Fatalf("same-workspace copy links %v", links)
	}
	if n := len(filmCopyRows(t, s, `workspace_id=$1`, source.ID)); n != 2 {
		t.Fatalf("the source holds %d films, want its own 2", n)
	}

	mine, _, err := s.CloneMaterial(ctx, cloner, note.ID, CloneTarget{Name: "Mine"})
	if err != nil {
		t.Fatal(err)
	}
	own := filmCopyRows(t, s, `workspace_id IS NULL AND user_id=$1`, cloner)
	if len(own) != 1 || !slices.Equal(own[0].copiedFrom, []string{film}) ||
		!slices.Equal(filmCopyLinks(t, mine.Content), []string{own[0].id}) {
		t.Fatalf("No workspace copy = %+v, links %v", own, filmCopyLinks(t, mine.Content))
	}
	mineAgain, _, err := s.CloneMaterial(ctx, cloner, mine.ID, CloneTarget{Name: "Mine again"})
	if err != nil {
		t.Fatal(err)
	}
	if links := filmCopyLinks(t, mineAgain.Content); !slices.Equal(links, []string{own[0].id}) ||
		len(filmCopyRows(t, s, `workspace_id IS NULL AND user_id=$1`, cloner)) != 1 {
		t.Fatalf("a No workspace copy of a No workspace note links %v", links)
	}
}

// A set's card films and a quiz's question films follow a single clone too,
// and a film past the cloner's per-file cap refuses the clone with the
// upload's error, as Clone to… does for the file.
func TestSetAndQuizClonesCopyFilms(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_film_kinds_owner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Films"})
	if err != nil {
		t.Fatal(err)
	}
	target, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Target"})
	if err != nil {
		t.Fatal(err)
	}
	front := filmCopyFilm(t, s, source.ID, owner, "front.cmv", 10, false)
	stem := filmCopyFilm(t, s, source.ID, owner, "stem.cmv", 10, false)
	set, err := materialdoc.FlashcardsDocument([]materialdoc.Card{{ID: "c", Front: "Wave", Film: &materialdoc.CardFilm{FileID: front}}})
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := materialdoc.QuizDocument(json.RawMessage(`[{"id":"q1","stem":[{"type":"film","fileId":"`+stem+`"}],
		"layout":"paper","labels":"letters","parts":[{"id":"q1:part:1","blocks":[{"type":"text","text":"True?"}],
		"answer":{"type":"boolean","correct":true},"marks":1,"solution":[]}]}]`), nil)
	if err != nil {
		t.Fatal(err)
	}
	for kind, c := range map[MaterialKind]struct{ content, film string }{
		"flashcards": {set, front},
		"quiz":       {quiz, stem},
	} {
		mt, err := s.CreateMaterial(ctx, Material{
			CreatedBy: owner, WorkspaceID: source.ID, WorkspaceName: source.Name, Kind: kind, Title: string(kind), Content: c.content,
		})
		if err != nil {
			t.Fatal(err)
		}
		clone, _, err := s.CloneMaterial(ctx, owner, mt.ID, CloneTarget{WorkspaceID: target.ID, Name: "Copy"})
		if err != nil {
			t.Fatal(err)
		}
		copies := filmCopyRows(t, s, `$1=ANY(copied_from)`, c.film)
		if len(copies) != 1 || copies[0].workspaceID != target.ID ||
			!slices.Equal(filmCopyLinks(t, clone.Content), []string{copies[0].id}) {
			t.Fatalf("%s copy films %+v, links %v", kind, copies, filmCopyLinks(t, clone.Content))
		}
	}

	limit := mustPlanLimits(t, s, PlanFree).SourceFileBytes
	big := filmCopyFilm(t, s, source.ID, owner, "big.cmv", limit+1, false)
	note, err := s.CreateMaterial(ctx, Material{
		CreatedBy: owner, WorkspaceID: source.ID, WorkspaceName: source.Name, Kind: "note", Title: "Big", Content: filmCopyNote(t, big),
	})
	if err != nil {
		t.Fatal(err)
	}
	var tooLarge *FileTooLargeError
	if _, _, err := s.CloneMaterial(ctx, owner, note.ID, CloneTarget{WorkspaceID: target.ID, Name: "Big copy"}); !errors.As(err, &tooLarge) || tooLarge.LimitBytes != limit {
		t.Fatalf("clone of a note with an over-cap film = %v, want FileTooLargeError at %d", err, limit)
	}
}

// A single clone's film copies count toward the workspace's file total alone
// (Epo 2026-12-22, FC-L1, "Workspace total only"): a note linking more films
// than an upload batch takes clones into a workspace with all of them.
func TestNoteCloneCopiesMoreFilmsThanAnUploadBatch(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_film_batch_owner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Films"})
	if err != nil {
		t.Fatal(err)
	}
	target, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Target"})
	if err != nil {
		t.Fatal(err)
	}
	batch := mustPlanLimits(t, s, PlanFree).FilesPerUpload
	films := make([]string, batch+1)
	for i := range films {
		films[i] = filmCopyFilm(t, s, source.ID, owner, "wave.cmv", 1, false)
	}
	note, err := s.CreateMaterial(ctx, Material{
		CreatedBy: owner, WorkspaceID: source.ID, WorkspaceName: source.Name, Kind: "note", Title: "Many", Content: filmCopyNote(t, films...),
	})
	if err != nil {
		t.Fatal(err)
	}
	clone, _, err := s.CloneMaterial(ctx, owner, note.ID, CloneTarget{WorkspaceID: target.ID, Name: "Many copy"})
	if err != nil {
		t.Fatalf("clone of a note linking %d films: %v", len(films), err)
	}
	if copies := filmCopyRows(t, s, `workspace_id=$1`, target.ID); len(copies) != len(films) ||
		len(filmCopyLinks(t, clone.Content)) != len(films) {
		t.Fatalf("%d film copies, %d links; want %d", len(copies), len(filmCopyLinks(t, clone.Content)), len(films))
	}
}

// A quiz question whose part holds only a film leaves a clone with the film it
// cannot take, here one in the trash: the quiz and its workspace still clone,
// with its other questions.
func TestClonesLeaveOutAQuestionEmptiedOfItsFilm(t *testing.T) {
	f := newStudyFixture(t, "film-emptied-clone")
	ctx := context.Background()
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 100, false)
	emptied := bankQuestion(t, "q1", "")
	emptied["parts"].([]any)[0].(map[string]any)["blocks"] = []any{map[string]any{"type": "film", "fileId": film}}
	kept := bankQuestion(t, "q2", "Name the wave.")
	kept["parts"].([]any)[0].(map[string]any)["id"] = "p2"
	raw, err := json.Marshal([]any{emptied, kept})
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Waves", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: raw, Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.TrashFile(ctx, f.user, film, AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	holds := func(what, content string) {
		t.Helper()
		if strings.Contains(content, `"film"`) || strings.Count(content, `"quiz_question"`) != 1 || !strings.Contains(content, "Name the wave.") {
			t.Fatalf("%s = %s", what, content)
		}
	}
	single, _, err := f.s.CloneMaterial(ctx, f.user, quiz.ID, CloneTarget{})
	if err != nil {
		t.Fatal(err)
	}
	holds("the quiz's clone", single.Content)
	clone, err := f.s.CloneWorkspace(ctx, f.user, f.ws.ID, WorkspaceCreate{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	var content string
	if err := f.s.pool.QueryRow(ctx, `SELECT content::text FROM materials WHERE workspace_id=$1 AND kind='quiz' AND title='Waves'`, clone.ID).Scan(&content); err != nil {
		t.Fatal(err)
	}
	holds("the workspace clone's quiz", content)
}

// The same for the quiz inside a note. A workspace clone gives the note's copy
// the source's index only while both read the same, so not once its quiz left
// a question out.
func TestNoteClonesLeaveOutAnEmbeddedQuestionEmptiedOfItsFilm(t *testing.T) {
	f := newStudyFixture(t, "film-emptied-note")
	ctx := context.Background()
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 100, false)
	question := func(id, stem string, block map[string]any) map[string]any {
		return map[string]any{"id": id, "stem": []any{map[string]any{"type": "text", "text": stem}}, "layout": "paper", "labels": "letters",
			"parts": []any{map[string]any{"id": id + ":part:1", "blocks": []any{block},
				"answer": map[string]any{"type": "boolean", "correct": true}, "marks": 1, "solution": []any{}}}}
	}
	played := question("q1", "Which wave is this?", map[string]any{"type": "film", "fileId": film})
	written := question("q2", "Name the wave.", map[string]any{"type": "text", "text": "True?"})
	indexed := func(title string, questions ...any) Material {
		t.Helper()
		note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
			Kind: "note", Title: title, Content: materialTestContent(t, "intro")})
		if err != nil {
			t.Fatal(err)
		}
		raw, err := json.Marshal(questions)
		if err != nil {
			t.Fatal(err)
		}
		quiz, err := f.s.CreateEmbeddedMaterial(ctx, f.user, note.ID, EmbeddedDraft{Kind: "quiz", Questions: raw})
		if err != nil {
			t.Fatal(err)
		}
		content := noteWithRefs(t, quiz)
		if _, err := f.s.UpdateMaterial(ctx, note.ID, MaterialPatch{Content: &content, UpdatedBy: f.user}); err != nil {
			t.Fatal(err)
		}
		index := uid("rgc")
		if _, err := f.s.pool.Exec(ctx, `INSERT INTO rag_contents(id,workspace_id,content_hash,status) VALUES($1,$2,$1,'ready')`, index, f.ws.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.pool.Exec(ctx, `INSERT INTO rag_material_contents(material_id,workspace_id,content_id) VALUES($1,$2,$3)`, note.ID, f.ws.ID, index); err != nil {
			t.Fatal(err)
		}
		if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET index_dirty_at=NULL, index_job_id=NULL, index_error=NULL WHERE id=$1`, note.ID); err != nil {
			t.Fatal(err)
		}
		return note
	}
	lecture := indexed("Lecture", played, written)
	indexed("Plain", written)
	if _, err := f.s.TrashFile(ctx, f.user, film, AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	holds := func(what, noteID string) {
		t.Helper()
		var content string
		if err := f.s.pool.QueryRow(ctx, `SELECT content::text FROM materials WHERE parent_material_id=$1`, noteID).Scan(&content); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(content, "Which wave") || !strings.Contains(content, "Name the wave.") {
			t.Fatalf("%s's quiz = %s", what, content)
		}
	}
	single, _, err := f.s.CloneMaterial(ctx, f.user, lecture.ID, CloneTarget{})
	if err != nil {
		t.Fatal(err)
	}
	holds("the note's clone", single.ID)
	clone, err := f.s.CloneWorkspace(ctx, f.user, f.ws.ID, WorkspaceCreate{Name: "Clone"})
	if err != nil {
		t.Fatal(err)
	}
	for title, kept := range map[string]bool{"Lecture": false, "Plain": true} {
		var id string
		var shares, dirty bool
		if err := f.s.pool.QueryRow(ctx, `SELECT m.id, EXISTS (SELECT 1 FROM rag_material_contents mc WHERE mc.material_id=m.id),
			m.index_dirty_at IS NOT NULL FROM materials m WHERE m.workspace_id=$1 AND m.title=$2`, clone.ID, title).Scan(&id, &shares, &dirty); err != nil {
			t.Fatal(err)
		}
		holds("the workspace clone's "+title, id)
		if shares != kept || dirty == kept {
			t.Fatalf("%s: takes the source's index = %v, dirty = %v; want %v", title, shares, dirty, kept)
		}
	}
}
