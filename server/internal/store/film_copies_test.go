package store

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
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

// leaveFree sets userID's storage meter so that free bytes are left on the
// Free plan.
func leaveFree(t *testing.T, s *Store, userID string, free int64) {
	t.Helper()
	ctx := context.Background()
	usage, err := s.unlockedStorageUsage(ctx, s.pool, userID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=used_bytes+$2 WHERE user_id=$1`,
		userID, usage.LimitBytes-free-usage.UsedBytes); err != nil {
		t.Fatal(err)
	}
}

// filmReader is a new user who reads workspaceID as a viewer: they play the
// films its items show and manage none.
func filmReader(t *testing.T, s *Store, workspaceID, label string) string {
	t.Helper()
	reader := newBlobTestUser(t, s, label)
	itemCloneMember(t, s, workspaceID, reader, "viewer")
	return reader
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

// A single note clone by someone who only plays its films (Epo 2026-12-22,
// "Files next to the copy") copies each once, as a file in the copy's chapter
// on the same stored object, paid by the cloner and descended from the
// original; the copy links it. A hidden film and one of a workspace they are
// not in play in the note and so come too; one the note never linked is
// dropped. Its manager's clone links the same films, wherever it goes (Epo
// 2026-12-24, "The same film, linked"), as the cloner's of their own copies.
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
	clone, copied, err := s.CloneMaterial(ctx, cloner, note.ID, CloneTarget{WorkspaceID: target.ID, TopicID: &topic.ID, Name: "Copy"})
	if err != nil {
		t.Fatal(err)
	}
	copies := filmCopyRows(t, s, `workspace_id=$1`, target.ID)
	if len(copies) != 2 {
		t.Fatalf("film copies = %+v, want both", copies)
	}
	c, kept := copies[0], copies[1]
	if c.name != "wave.cmv" {
		c, kept = kept, c
	}
	var stays bool
	if err := s.pool.QueryRow(ctx, `SELECT hidden FROM files WHERE id=$1`, kept.id).Scan(&stays); err != nil || !stays ||
		!slices.Equal(kept.copiedFrom, []string{hidden}) {
		t.Fatalf("the hidden film's copy = %+v, hidden %v, %v", kept, stays, err)
	}
	if c.id == film || c.topicID != topic.ID || c.payer != cloner || c.name != "wave.cmv" || c.blob != "films/"+film ||
		!slices.Equal(c.copiedFrom, []string{film}) {
		t.Fatalf("film copy = %+v", c)
	}
	if links := filmCopyLinks(t, clone.Content); !slices.Equal(links, []string{c.id, kept.id}) {
		t.Fatalf("copy links %v, want %s and %s", links, c.id, kept.id)
	}
	if copied.Files != 2 || len(copied.Thumbnails) != 2 ||
		!slices.Contains(copied.Thumbnails, ThumbnailCopy{FileID: c.id, From: "thumbs/" + film + "/still.webp", To: "thumbs/" + c.id + "/still.webp"}) {
		t.Fatalf("copied %d files, thumbnails %+v", copied.Files, copied.Thumbnails)
	}
	var noteBytes int64
	if err := s.pool.QueryRow(ctx, `SELECT size_bytes + thumbnail_bytes FROM materials WHERE id=$1`, clone.ID).Scan(&noteBytes); err != nil {
		t.Fatal(err)
	}
	if grew := filmCopyUsed(t, s, cloner) - before; grew != 1010+noteBytes {
		t.Fatalf("the cloner's storage grew %d, want the films' 1010 and the note's %d", grew, noteBytes)
	}

	// The owner's copies link both films, in their workspace or none.
	for _, target := range []CloneTarget{{WorkspaceID: source.ID, Name: "Again"}, {Name: "Loose"}} {
		again, _, err := s.CloneMaterial(ctx, owner, note.ID, target)
		if err != nil {
			t.Fatal(err)
		}
		if links := filmCopyLinks(t, again.Content); !slices.Equal(links, []string{film, hidden}) {
			t.Fatalf("their manager's copy links %v", links)
		}
		if _, err := s.MaterialFilm(ctx, again.ID, hidden); err != nil {
			t.Fatalf("and does not play them: %v", err)
		}
	}
	if n := len(filmCopyRows(t, s, `user_id=$1`, owner)); n != 2 {
		t.Fatalf("the owner holds %d films, want their own 2", n)
	}

	mine, _, err := s.CloneMaterial(ctx, cloner, note.ID, CloneTarget{Name: "Mine"})
	if err != nil {
		t.Fatal(err)
	}
	own := filmCopyRows(t, s, `workspace_id IS NULL AND user_id=$1`, cloner)
	links := filmCopyLinks(t, mine.Content)
	if len(own) != 2 || len(links) != 2 || !slices.ContainsFunc(own, func(r filmCopyRow) bool {
		return r.id == links[0] && slices.Equal(r.copiedFrom, []string{film})
	}) {
		t.Fatalf("No workspace copy = %+v, links %v", own, filmCopyLinks(t, mine.Content))
	}
	mineAgain, _, err := s.CloneMaterial(ctx, cloner, mine.ID, CloneTarget{Name: "Mine again"})
	if err != nil {
		t.Fatal(err)
	}
	if again := filmCopyLinks(t, mineAgain.Content); !slices.Equal(again, links) ||
		len(filmCopyRows(t, s, `workspace_id IS NULL AND user_id=$1`, cloner)) != 2 {
		t.Fatalf("a No workspace copy of a No workspace note links %v", again)
	}

	elsewhere, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Not theirs"})
	if err != nil {
		t.Fatal(err)
	}
	unread := filmCopyFilm(t, s, elsewhere.ID, owner, "away.cmv", 10, false)
	away, err := s.CreateMaterial(ctx, Material{
		CreatedBy: owner, WorkspaceID: source.ID, WorkspaceName: source.Name, Kind: "note", Title: "Away",
		Content: filmCopyNote(t, unread),
	})
	if err != nil {
		t.Fatal(err)
	}
	taken := func() int {
		t.Helper()
		left, _, err := s.CloneMaterial(ctx, cloner, away.ID, CloneTarget{Name: "Away"})
		if err != nil {
			t.Fatal(err)
		}
		return len(filmCopyLinks(t, left.Content))
	}
	if n := taken(); n != 1 {
		t.Fatalf("a film the note plays them is left out: %d", n)
	}
	if _, err := s.pool.Exec(ctx, `UPDATE file_links SET opens=false WHERE material_id=$1`, away.ID); err != nil {
		t.Fatal(err)
	}
	if n := taken(); n != 0 {
		t.Fatalf("a film the cloner can't open stays: %d", n)
	}
}

// A clone is gated on all it brings: a note's pictures and films together, not
// each against the same free storage (Epo 2026-12-23, OC-M2).
func TestNoteCloneGatesFilmsAfterPictures(t *testing.T) {
	f := newStudyFixture(t, "clone-gate")
	ctx := context.Background()
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 1000, false)
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Waves", Content: filmCopyNote(t, film)})
	if err != nil {
		t.Fatal(err)
	}
	image := picture(t, f.s, note.ID, f.user, "image/png", 1000)
	if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET workspace_id=$2 WHERE id=$1`, image, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET content=jsonb_set(content::jsonb, '{value,0}',
		jsonb_build_object('type','img','id','pic','assetId',$2::text,'children',jsonb_build_array(jsonb_build_object('text',''))))
		WHERE id=$1`, note.ID, image); err != nil {
		t.Fatal(err)
	}
	reader := filmReader(t, f.s, f.ws.ID, "clone-gate-reader")
	before := filmCopyUsed(t, f.s, reader)
	if _, copied, err := f.s.CloneMaterial(ctx, reader, note.ID, CloneTarget{Name: "Copy"}); err != nil || copied.Files != 1 {
		t.Fatalf("clone = %+v, %v", copied, err)
	}
	needs := filmCopyUsed(t, f.s, reader) - before
	if _, err := f.s.pool.Exec(ctx, `DELETE FROM files WHERE workspace_id IS NULL AND user_id=$1`, reader); err != nil {
		t.Fatal(err)
	}
	leaveFree(t, f.s, reader, needs-1)
	var quota *QuotaExceededError
	if _, _, err := f.s.CloneMaterial(ctx, reader, note.ID, CloneTarget{Name: "Over"}); !errors.As(err, &quota) {
		t.Fatalf("a clone one byte past the storage: %v", err)
	}
	leaveFree(t, f.s, reader, needs)
	if _, _, err := f.s.CloneMaterial(ctx, reader, note.ID, CloneTarget{Name: "Fits"}); err != nil {
		t.Fatal(err)
	}
}

// A set's card films and a quiz's question films follow a reader's clone too,
// and a film past the cloner's per-file cap is left out and named (Epo
// 2026-12-23, "One rule everywhere").
func TestSetAndQuizClonesCopyFilms(t *testing.T) {
	s := openMaterialTestStore(t)
	ctx := context.Background()
	owner := newBlobTestUser(t, s, "u_film_kinds_owner")
	source, err := s.CreateWorkspace(ctx, owner, WorkspaceCreate{Name: "Films"})
	if err != nil {
		t.Fatal(err)
	}
	reader := filmReader(t, s, source.ID, "u_film_kinds_reader")
	target, err := s.CreateWorkspace(ctx, reader, WorkspaceCreate{Name: "Target"})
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
		clone, _, err := s.CloneMaterial(ctx, reader, mt.ID, CloneTarget{WorkspaceID: target.ID, Name: "Copy"})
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
	clone, copied, err := s.CloneMaterial(ctx, reader, note.ID, CloneTarget{WorkspaceID: target.ID, Name: "Big copy"})
	if err != nil || len(filmCopyLinks(t, clone.Content)) != 0 ||
		!slices.Equal(copied.Dropped, []DroppedAsset{{AssetID: big, LimitBytes: limit, Name: "big.cmv"}}) {
		t.Fatalf("clone of a note with an over-cap film left out %+v, %v", copied.Dropped, err)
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
	reader := filmReader(t, s, source.ID, "u_film_batch_reader")
	target, err := s.CreateWorkspace(ctx, reader, WorkspaceCreate{Name: "Target"})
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
	clone, _, err := s.CloneMaterial(ctx, reader, note.ID, CloneTarget{WorkspaceID: target.ID, Name: "Many copy"})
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
	single, copied, err := f.s.CloneMaterial(ctx, f.user, quiz.ID, CloneTarget{})
	if err != nil || !slices.Equal(copied.Dropped, []DroppedAsset{{QuestionID: "q1", AssetID: film, Number: 1}}) {
		t.Fatalf("the clone left out %+v, %v", copied.Dropped, err)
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

// A copy links the film already where it goes (Epo 2026-12-23, "One rule
// everywhere"): one stored film, whichever file of it the source links, one
// hidden from members too, whom its quiz or note plays it to.
func TestCopiesLinkTheFilmAlreadyThere(t *testing.T) {
	f := newStudyFixture(t, "film-there")
	ctx := context.Background()
	reader := filmReader(t, f.s, f.ws.ID, "film-there-reader")
	target, err := f.s.CreateWorkspace(ctx, reader, WorkspaceCreate{Name: "Target"})
	if err != nil {
		t.Fatal(err)
	}
	film := filmCopyFilm(t, f.s, f.ws.ID, f.user, "wave.cmv", 100, false)
	there := filmCopyFilm(t, f.s, target.ID, reader, "mine.cmv", 100, true)
	if _, err := f.s.pool.Exec(ctx, `UPDATE files SET blob_path='films/'||$1 WHERE id=$2`, film, there); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal([]any{bankQuestion(t, "q1", "Watch", filmBlock(film))})
	if err != nil {
		t.Fatal(err)
	}
	quiz, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Waves", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: raw, Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Waves", Content: filmCopyNote(t, film)})
	if err != nil {
		t.Fatal(err)
	}
	links := func(id string) []string {
		t.Helper()
		clone, copied, err := f.s.CloneMaterial(ctx, reader, id, CloneTarget{WorkspaceID: target.ID, Name: "Copy of " + id})
		if err != nil || len(copied.Dropped) != 0 {
			t.Fatalf("clone left out %+v, %v", copied.Dropped, err)
		}
		return filmCopyLinks(t, clone.Content)
	}
	for _, id := range []string{quiz.ID, note.ID} {
		if got := links(id); !slices.Equal(got, []string{there}) || len(filmCopyRows(t, f.s, `workspace_id=$1`, target.ID)) != 1 {
			t.Fatalf("the copy of %s links %v, want the hidden film there", id, got)
		}
	}
}

// A workspace clone takes a film its items link though it was moved to another
// workspace, and goes on without it, counted, when it does not fit the
// cloner's storage (Epo 2026-12-23, OC-L1). One who manages it there links it.
func TestWorkspaceCloneTakesAMovedFilm(t *testing.T) {
	f := newStudyFixture(t, "film-moved")
	ctx := context.Background()
	other, err := f.s.CreateWorkspace(ctx, f.user, WorkspaceCreate{Name: "Other"})
	if err != nil {
		t.Fatal(err)
	}
	here := filmCopyFilm(t, f.s, f.ws.ID, f.user, "here.cmv", 100, false)
	moved := filmCopyFilm(t, f.s, other.ID, f.user, "moved.cmv", 100, false)
	if _, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Waves", Content: filmCopyNote(t, here, moved)}); err != nil {
		t.Fatal(err)
	}
	reader := filmReader(t, f.s, f.ws.ID, "film-moved-reader")
	clone := func(cloner string) (string, []filmCopyRow, int) {
		t.Helper()
		made, _, skipped, err := f.s.CloneWorkspaceThumbnails(ctx, cloner, f.ws.ID, WorkspaceCreate{Name: "Clone"})
		if err != nil {
			t.Fatal(err)
		}
		var content string
		if err := f.s.pool.QueryRow(ctx, `SELECT content::text FROM materials WHERE workspace_id=$1 AND kind='note'`, made.ID).Scan(&content); err != nil {
			t.Fatal(err)
		}
		return content, filmCopyRows(t, f.s, `workspace_id=$1`, made.ID), skipped
	}
	content, files, skipped := clone(f.user)
	if links := filmCopyLinks(t, content); skipped != 0 || len(files) != 1 || !slices.Equal(links, []string{files[0].id, moved}) {
		t.Fatalf("its manager's clone links %v of %+v", links, files)
	}
	before := filmCopyUsed(t, f.s, reader)
	content, files, skipped = clone(reader)
	if links := filmCopyLinks(t, content); skipped != 0 || len(files) != 2 || len(links) != 2 ||
		!slices.ContainsFunc(files, func(r filmCopyRow) bool { return r.id == links[1] && slices.Contains(r.copiedFrom, moved) }) {
		t.Fatalf("the clone's note links %v of %+v", links, files)
	}
	leaveFree(t, f.s, reader, filmCopyUsed(t, f.s, reader)-before-50)
	content, files, skipped = clone(reader)
	if links := filmCopyLinks(t, content); skipped != 1 || len(files) != 1 || !slices.Equal(links, []string{files[0].id}) {
		t.Fatalf("past the storage the clone links %v of %+v, %d left out", links, files, skipped)
	}
}

// A pasted film stays the same film when its paster manages it, wherever it is
// (Epo 2026-12-24, "The same film, linked"): nothing is copied or charged.
// Another they can play becomes a file of the note's workspace (Epo
// 2026-12-23), in the note's topic, hidden as the note is, charged to them,
// once. One there keeps its link, in the trash too, for an undo or a restore.
// One the note already showed when last saved keeps its link, so moving its
// block drops nothing (OC-M1); one the paster can't open or over their cap is
// left out and answered, and one past their storage is refused.
func TestPastedFilmsBecomeTheNotesFiles(t *testing.T) {
	f := newStudyFixture(t, "film-paste")
	ctx := context.Background()
	editor := newBlobTestUser(t, f.s, "film-paste-editor")
	stranger := newBlobTestUser(t, f.s, "film-paste-stranger")
	itemCloneMember(t, f.s, f.ws.ID, editor, "editor")
	topic, err := f.s.AddTopic(ctx, f.ws.ID, f.user, "Week 1", "")
	if err != nil {
		t.Fatal(err)
	}
	note, err := f.s.CreateMaterial(ctx, Material{CreatedBy: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Kind: "note", Title: "Target", TopicID: &topic.ID, Content: filmCopyNote(t)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET hidden=true WHERE id=$1`, note.ID); err != nil {
		t.Fatal(err)
	}
	limits := mustPlanLimits(t, f.s, PlanFree)
	paste := func(ids ...string) (map[string]string, PasteOutcome) {
		t.Helper()
		adopted, out, err := f.s.AdoptFilms(ctx, editor, f.ws.ID, note.ID, ids, limits)
		if err != nil {
			t.Fatal(err)
		}
		return adopted, out
	}
	mine := filmCopyFilm(t, f.s, "", editor, "wave.cmv", 100, false)
	trashed := filmCopyFilm(t, f.s, f.ws.ID, f.user, "here.cmv", 100, false)
	if _, err := f.s.TrashFile(ctx, f.user, trashed, AgentOperation{}); err != nil {
		t.Fatal(err)
	}
	shown := filmCopyFilm(t, f.s, "", stranger, "shown.cmv", 100, false)
	big := filmCopyFilm(t, f.s, "", stranger, "big.cmv", limits.SourceFileBytes+1, false)
	late := filmCopyFilm(t, f.s, "", stranger, "late.cmv", 100, false)
	private := filmCopyFilm(t, f.s, "", stranger, "private.cmv", 100, false)
	theirs, err := f.s.CreateWorkspace(ctx, stranger, WorkspaceCreate{Name: "Theirs"})
	if err != nil {
		t.Fatal(err)
	}
	placed := filmCopyFilm(t, f.s, theirs.ID, stranger, "placed.cmv", 100, false)
	shared, err := f.s.CreateMaterial(ctx, Material{CreatedBy: stranger, Kind: "note", Title: "Shared", Content: filmCopyNote(t, shown, placed, big, late)})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET privacy='link' WHERE id=$1`, shared.ID); err != nil {
		t.Fatal(err)
	}
	redeemLink(t, f.s, editor, shared.ID)

	before := filmCopyUsed(t, f.s, editor)
	adopted, out := paste(mine, trashed, shown, placed, private, big)
	if adopted[trashed] != trashed || adopted[mine] != mine || adopted[shown] == "" || adopted[shown] == shown || adopted[placed] == "" || out.Refused != nil || out.Files != 2 ||
		!slices.Equal(out.Dropped, []DroppedAsset{{AssetID: private}, {AssetID: big, LimitBytes: limits.SourceFileBytes, Name: "big.cmv"}}) {
		t.Fatalf("paste = %v, %+v", adopted, out)
	}
	if grew := filmCopyUsed(t, f.s, editor) - before; grew != 200 {
		t.Fatalf("the paster was charged %d, want the two copies' 200", grew)
	}
	var hidden bool
	copies := filmCopyRows(t, f.s, `id=$1`, adopted[shown])
	if err := f.s.pool.QueryRow(ctx, `SELECT hidden FROM files WHERE id=$1`, adopted[shown]).Scan(&hidden); err != nil || !hidden ||
		copies[0].workspaceID != f.ws.ID || copies[0].topicID != topic.ID || copies[0].payer != editor {
		t.Fatalf("the copy = %+v, hidden %v, %v", copies, hidden, err)
	}

	if _, err := f.s.MaterialFilm(ctx, note.ID, mine); err != nil {
		t.Fatalf("the note does not play the paster's own film: %v", err)
	}

	// An embedded quiz pasted after them links the film and that copy.
	source, err := f.s.CreateMaterial(ctx, Material{CreatedBy: editor, Kind: "note", Title: "Source", Content: filmCopyNote(t)})
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal([]any{bankQuestion(t, "q1", "Watch", filmBlock(mine), filmBlock(shown), filmBlock(big))})
	if err != nil {
		t.Fatal(err)
	}
	embedded, err := f.s.CreateEmbeddedMaterial(ctx, editor, source.ID, EmbeddedDraft{Kind: "quiz", Questions: raw})
	if err != nil {
		t.Fatal(err)
	}
	quizzes, out, err := f.s.AdoptEmbeddedMaterials(ctx, editor, note.ID, []EmbeddedAdoption{{SourceID: embedded.ID}}, limits)
	if err != nil || out.Refused != nil || !slices.Equal(out.Dropped, []DroppedAsset{{AssetID: big, LimitBytes: limits.SourceFileBytes, Name: "big.cmv"}}) {
		t.Fatalf("pasted quiz = %v, %+v, %v", quizzes, out, err)
	}
	quiz, err := f.s.GetMaterial(ctx, quizzes[0])
	if err != nil || !slices.Equal(filmCopyLinks(t, quiz.Content), []string{mine, adopted[shown]}) {
		t.Fatalf("the pasted quiz links %v, want %s and %s, %v", filmCopyLinks(t, quiz.Content), mine, adopted[shown], err)
	}

	if _, err := f.s.pool.Exec(ctx, `UPDATE user_storage SET used_bytes=$2 WHERE user_id=$1`, editor, limits.StorageBytes-50); err != nil {
		t.Fatal(err)
	}
	if adopted, out := paste(late, trashed); out.Refused == nil || adopted[late] != "" || adopted[trashed] != trashed || len(out.Dropped) != 0 {
		t.Fatalf("a paste past the storage = %v, %+v", adopted, out)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET content=$2 WHERE id=$1`, note.ID, filmCopyNote(t, private, late)); err != nil {
		t.Fatal(err)
	}
	if adopted, out := paste(private, late); out.Refused != nil || adopted[private] != private || adopted[late] != late || len(out.Dropped) != 0 {
		t.Fatalf("films the note already shows = %v, %+v", adopted, out)
	}
}

// A picture or clip over the copier's cap is left out of a quiz made from a
// bank or copied from one, and named, as a film is (Epo 2026-12-23, OC-L3), and
// a graded quiz's copy of a quiz that would lose a whole question names it by
// number.
func TestQuizCopiesNamePicturesTheyLose(t *testing.T) {
	f := newAssignmentFixture(t, "quiz-copy-pictures")
	ctx := context.Background()
	source, err := f.s.CreateQuiz(ctx, Quiz{UserID: f.user, Name: "Paper", WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		Questions: json.RawMessage(`[]`), Privacy: PrivacyPrivate})
	if err != nil {
		t.Fatal(err)
	}
	image := func(id string) map[string]any {
		return map[string]any{"type": "image", "image": map[string]any{"assetId": id}, "width": 10.0, "height": 10.0}
	}
	bank := defaultBank(t, f.s, f.user)
	saved, err := f.s.CreateItemBankQuestion(ctx, f.user, bank,
		bankQuestion(t, "q1", "Label it", image(readyAsset(t, f.s, source.ID, f.user, "image"))), nil)
	if err != nil {
		t.Fatal(err)
	}
	own := questions.AssetIDs(saved.Question)[0]
	limit := mustPlanLimits(t, f.s, PlanFree).ImageBytes
	if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET size_bytes=$2, name='map.png' WHERE id=$1`, own, limit+1); err != nil {
		t.Fatal(err)
	}
	_, copied, err := f.s.CreateQuizFromBank(ctx, BankQuiz{ActorID: f.user, BankID: bank, WorkspaceID: f.ws.ID,
		WorkspaceName: f.ws.Name, QuestionIDs: []string{saved.ID}, Title: "Quiz"})
	if err != nil || !slices.Equal(copied.Dropped, []DroppedAsset{{QuestionID: saved.ID, AssetID: own, LimitBytes: limit, Name: "map.png"}}) {
		t.Fatalf("the quiz left out %+v, %v", copied.Dropped, err)
	}
	// A move, and a save or Add to bank of a part holding nothing else, refuse
	// by name.
	elsewhere, err := f.s.CreateItemBank(ctx, f.user, "Maps", "", "")
	if err != nil {
		t.Fatal(err)
	}
	var tooLarge *FileTooLargeError
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank, elsewhere.ID, []string{saved.ID}, true); !errors.As(err, &tooLarge) ||
		*tooLarge != (FileTooLargeError{LimitBytes: limit, Name: "map.png"}) {
		t.Fatalf("the move = %v", err)
	}
	large := picture(t, f.s, source.ID, f.user, "image/png", int(limit)+1)
	for what, save := range map[string]func(context.Context, string, string, map[string]any, []string) (ItemBankQuestion, error){
		"save": f.s.CreateItemBankQuestion, "Add to bank": f.s.AddToItemBank} {
		alone := bankQuestion(t, "q1", "")
		alone["parts"].([]any)[0].(map[string]any)["blocks"] = []any{image(large)}
		tooLarge = nil
		if _, err := save(ctx, f.user, bank, alone, nil); !errors.As(err, &tooLarge) ||
			*tooLarge != (FileTooLargeError{LimitBytes: limit, Name: "picture"}) {
			t.Fatalf("the %s = %v", what, err)
		}
	}
	// A move of a part that held a picture gone since, with a large one in its
	// stem, gives both reasons (Epo 2026-12-23); a save blames neither.
	gone := readyAsset(t, f.s, source.ID, f.user, "image")
	both := bankQuestion(t, "q1", "", image(readyAsset(t, f.s, source.ID, f.user, "image")))
	both["parts"].([]any)[0].(map[string]any)["blocks"] = []any{image(gone)}
	kept, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, both, nil)
	if err != nil {
		t.Fatal(err)
	}
	held := questions.AssetIDs(kept.Question)
	if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET size_bytes=$2 WHERE id=$1`, held[0], limit+1); err != nil {
		t.Fatal(err)
	}
	if err := f.s.DeleteEditorAsset(ctx, f.user, held[1]); err != nil {
		t.Fatal(err)
	}
	var refused *EmptiedQuestionsError
	if _, _, err := f.s.CopyItemBankQuestions(ctx, f.user, bank, elsewhere.ID, []string{kept.ID}, true); !errors.As(err, &refused) ||
		len(refused.Dropped) != 2 || refused.Dropped[0].LimitBytes != limit || refused.Dropped[1].LimitBytes != 0 {
		t.Fatalf("the move of both = %v", err)
	}
	if _, err := f.s.CreateItemBankQuestion(ctx, f.user, bank, kept.Question, nil); !errors.Is(err, ErrBankQuestionAssets) {
		t.Fatalf("the save of both = %v", err)
	}

	// The same in a copy of a quiz: a graded quiz's, a clone's and its
	// workspace's.
	pictured := bankQuestion(t, "q1", "Label it", image(large))
	raw, err := json.Marshal([]any{pictured})
	if err != nil {
		t.Fatal(err)
	}
	content, err := materialdoc.QuizDocument(raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE materials SET content=$2 WHERE id=$1`, source.ID, content); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET workspace_id=$2 WHERE id=$1`, large, f.ws.ID); err != nil {
		t.Fatal(err)
	}
	left := DroppedAsset{AssetID: large, LimitBytes: limit, Name: "picture"}
	if clone, copied, err := f.s.CloneMaterial(ctx, f.user, source.ID, CloneTarget{Name: "Copy"}); err != nil ||
		!slices.Equal(copied.Dropped, []DroppedAsset{left}) || strings.Contains(clone.Content, "assetId") {
		t.Fatalf("the clone left out %+v, %v", copied.Dropped, err)
	}
	if _, _, skipped, err := f.s.CloneWorkspaceThumbnails(ctx, f.user, f.ws.ID, WorkspaceCreate{Name: "Copy"}); err != nil || skipped != 1 {
		t.Fatalf("the workspace clone left out %d, %v", skipped, err)
	}
	form := gradedForm(time.Now().Add(time.Hour))
	graded := QuizCopy{ActorID: f.user, WorkspaceID: f.ws.ID, WorkspaceName: f.ws.Name,
		SourceID: source.ID, Questions: []map[string]any{pictured}, Title: "Test", Form: *form}
	left.QuestionID = "q1"
	if _, copied, err := f.s.CopyQuizToGradedQuiz(ctx, graded, time.Now()); err != nil || !slices.Equal(copied.Dropped, []DroppedAsset{left}) {
		t.Fatalf("the graded copy left out %+v, %v", copied.Dropped, err)
	}

	lone := bankQuestion(t, "q2", "Name it")
	lone["parts"].([]any)[0].(map[string]any)["blocks"] = []any{image(readyAsset(t, f.s, source.ID, f.user, "image"))}
	graded.Questions = []map[string]any{bankQuestion(t, "q1", "Define osmosis"), lone}
	if _, err := f.s.pool.Exec(ctx, `UPDATE editor_assets SET trashed_at=now() WHERE material_id=$1`, source.ID); err != nil {
		t.Fatal(err)
	}
	_, _, err = f.s.CopyQuizToGradedQuiz(ctx, graded, time.Now())
	var emptied *EmptiedQuestionsError
	if !errors.As(err, &emptied) || len(emptied.Dropped) != 1 || emptied.Dropped[0].Number != 2 {
		t.Fatalf("the graded copy = %v", err)
	}

	// A film moved to another workspace of theirs stays linked, and the graded
	// quiz plays it.
	other, err := f.s.CreateWorkspace(ctx, f.user, WorkspaceCreate{Name: "Other"})
	if err != nil {
		t.Fatal(err)
	}
	moved := filmCopyFilm(t, f.s, other.ID, f.user, "moved.cmv", 100, false)
	graded.Questions = []map[string]any{bankQuestion(t, "q1", "Watch", filmBlock(moved))}
	made, _, err := f.s.CopyQuizToGradedQuiz(ctx, graded, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if back := filmCopyRows(t, f.s, `workspace_id=$1`, f.ws.ID); len(back) != 0 {
		t.Fatalf("the moved film was copied: %+v", back)
	}
	if _, err := f.s.AssignmentFilm(ctx, f.user, made.ID, moved); err != nil {
		t.Fatalf("the graded quiz does not play it: %v", err)
	}
}
