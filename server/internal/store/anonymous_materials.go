package store

import (
	"context"
	"encoding/json"
	"slices"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// Signed-out visitors read standalone link/public quizzes, flashcard sets and
// notes. Workspace materials have no sharing of their own, so they are not
// reachable here; a visible note's embedded quizzes and flashcard sets are
// reached only through the note (AnonymousNote). Visibility and the owner's
// lifecycle are read in the same statement as the content.
const anonymousMaterialFrom = `
 FROM materials m JOIN users owner ON owner.id=m.owner_user_id
 WHERE m.id=$1 AND m.kind=$2 AND m.workspace_id IS NULL AND m.parent_material_id IS NULL
   AND m.privacy IN ('link','public') AND m.trashed_at IS NULL
   AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL
   AND owner.suspended_at IS NULL`

// AnonymousQuiz holds the full questions, keys included: the share handler
// sends learner views and grades against the keys on the server.
type AnonymousQuiz struct {
	Description   string          `json:"description,omitempty"`
	Tags          []string        `json:"tags,omitempty" nullable:"false"`
	HasCoverImage bool            `json:"hasCoverImage,omitempty"`
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Privacy       Privacy         `json:"privacy"`
	Questions     json.RawMessage `json:"questions"`
	UpdatedAt     time.Time       `json:"updatedAt"`
	Provenance    *Provenance     `json:"provenance,omitempty"`
	Author        MaterialAuthor  `json:"author"`
}

// AnonymousFlashcards carries card text only, never the owner's study state.
type AnonymousFlashcards struct {
	Description   string             `json:"description,omitempty"`
	Tags          []string           `json:"tags,omitempty" nullable:"false"`
	HasCoverImage bool               `json:"hasCoverImage,omitempty"`
	ID            string             `json:"id"`
	Name          string             `json:"name"`
	Privacy       Privacy            `json:"privacy"`
	Color         UserColor          `json:"color"`
	Cards         []materialdoc.Card `json:"cards" nullable:"false"`
	UpdatedAt     time.Time          `json:"updatedAt"`
	Provenance    *Provenance        `json:"provenance,omitempty"`
	Author        MaterialAuthor     `json:"author"`
}

// MaterialAuthor is the owner public pages show next to a shared item.
type MaterialAuthor struct {
	Name      string `json:"name"`
	AvatarURL string `json:"avatarUrl,omitempty"`
}

// The owner's display name and avatar, resolved like the collaborator list.
const (
	authorNameSQL   = `COALESCE(owner.name,'')`
	authorAvatarSQL = `COALESCE('/icons/' || NULLIF(owner.avatar_icon_id,'') || '.svg', owner.avatar_url,'')`
	authorCols      = authorNameSQL + `, ` + authorAvatarSQL
)

// MaterialAuthorOf reads the owner of a material for its shared page.
func (s *Store) MaterialAuthorOf(ctx context.Context, materialID string) (MaterialAuthor, error) {
	var author MaterialAuthor
	err := s.pool.QueryRow(ctx, `SELECT `+authorCols+` FROM materials m JOIN users owner ON owner.id=m.owner_user_id WHERE m.id=$1`, materialID).
		Scan(&author.Name, &author.AvatarURL)
	if isNoRows(err) {
		return author, ErrNotFound
	}
	return author, err
}

const materialTagNames = `ARRAY(SELECT DISTINCT t.name FROM entity_tags et JOIN tags t ON t.id=et.tag_id
 WHERE et.material_id=m.id ORDER BY t.name)`

const liveCover = `a.purpose='cover' AND a.status='ready' AND a.trashed_at IS NULL`
const materialCover = `a.material_id=m.id AND m.cover->>'style'='image' AND a.id=m.cover->>'asset' AND ` + liveCover

// PublicCover rechecks the share when a preview bot fetches the banner.
// Only the current image qualifies, even if the item also has a custom icon.
func (s *Store) PublicCover(ctx context.Context, id, kind string) (path, contentType string, err error) {
	if kind == "workspaces" {
		err = s.pool.QueryRow(ctx, `SELECT a.object_path, a.content_type
            FROM workspaces w JOIN users owner ON owner.id=w.user_id
            JOIN editor_assets a ON a.workspace_id=w.id AND a.material_id IS NULL AND a.id=w.cover->>'asset'
            WHERE `+summaryAccess+` AND w.cover->>'style'='image' AND `+liveCover, id).Scan(&path, &contentType)
	} else {
		materialKind := map[string]string{"notes": "note", "quizzes": "quiz", "flashcards": "flashcards"}[kind]
		if materialKind == "" {
			return "", "", ErrNotFound
		}
		err = s.pool.QueryRow(ctx, `SELECT a.object_path, a.content_type FROM editor_assets a
            WHERE EXISTS (SELECT 1 `+anonymousMaterialFrom+` AND `+materialCover+`)`, id, materialKind).Scan(&path, &contentType)
	}
	if isNoRows(err) {
		return "", "", ErrNotFound
	}
	return path, contentType, err
}

type anonymousRow struct {
	Description   string
	Tags          []string
	HasCoverImage bool
	Material
	Author MaterialAuthor
}

func (s *Store) anonymousMaterial(ctx context.Context, id, kind string) (anonymousRow, error) {
	var row anonymousRow
	var provenance []byte
	err := s.pool.QueryRow(ctx, `SELECT m.id, m.title, m.privacy, m.color, m.note_font, m.content, m.provenance, m.updated_at, m.description, `+materialTagNames+`,
        EXISTS (SELECT 1 FROM editor_assets a WHERE `+materialCover+`), `+authorCols+anonymousMaterialFrom, id, kind).
		Scan(&row.ID, &row.Title, &row.Privacy, &row.Color, &row.NoteFont, &row.Content, &provenance, &row.UpdatedAt, &row.Description, &row.Tags, &row.HasCoverImage, &row.Author.Name, &row.Author.AvatarURL)
	if isNoRows(err) {
		return row, ErrNotFound
	}
	if err != nil {
		return row, err
	}
	row.Provenance, err = decodeProvenance(provenance)
	return row, err
}

// quizQuestions is a quiz's full questions, keys included, "[]" when empty.
func quizQuestions(content string) (json.RawMessage, error) {
	qs, _, err := materialdoc.ExtractQuiz(content)
	if len(qs) == 0 && err == nil {
		qs = json.RawMessage("[]")
	}
	return qs, err
}

// writtenCards is a set's cards without blank ones: a new set starts with one
// empty card, and visitors only study written ones.
func writtenCards(content string) ([]materialdoc.Card, error) {
	cards, err := materialdoc.ExtractFlashcards(content)
	return slices.DeleteFunc(cards, func(c materialdoc.Card) bool {
		return c.Blank()
	}), err
}

func (s *Store) AnonymousQuiz(ctx context.Context, id string) (AnonymousQuiz, error) {
	mt, err := s.anonymousMaterial(ctx, id, "quiz")
	if err != nil {
		return AnonymousQuiz{}, err
	}
	qs, err := quizQuestions(mt.Content)
	if err != nil {
		return AnonymousQuiz{}, err
	}
	return AnonymousQuiz{ID: mt.ID, HasCoverImage: mt.HasCoverImage, Description: mt.Description, Tags: mt.Tags, Name: mt.Title, Privacy: mt.Privacy, Questions: qs, UpdatedAt: mt.UpdatedAt, Provenance: mt.Provenance, Author: mt.Author}, nil
}

func (s *Store) AnonymousFlashcards(ctx context.Context, id string) (AnonymousFlashcards, error) {
	mt, err := s.anonymousMaterial(ctx, id, "flashcards")
	if err != nil {
		return AnonymousFlashcards{}, err
	}
	cards, err := writtenCards(mt.Content)
	if err != nil {
		return AnonymousFlashcards{}, err
	}
	return AnonymousFlashcards{ID: mt.ID, HasCoverImage: mt.HasCoverImage, Description: mt.Description, Tags: mt.Tags, Name: mt.Title, Privacy: mt.Privacy, Color: mt.Color, Cards: cards, UpdatedAt: mt.UpdatedAt, Provenance: mt.Provenance, Author: mt.Author}, nil
}

// AnonymousNote is a standalone note's read projection (Plate JSON), which the
// page renders with the static renderer, and the quizzes and flashcard sets
// embedded in it.
type AnonymousNote struct {
	Description   string           `json:"description,omitempty"`
	Tags          []string         `json:"tags,omitempty" nullable:"false"`
	HasCoverImage bool             `json:"hasCoverImage,omitempty"`
	ID            string           `json:"id"`
	Name          string           `json:"name"`
	Privacy       Privacy          `json:"privacy"`
	Content       json.RawMessage  `json:"content"`
	UpdatedAt     time.Time        `json:"updatedAt"`
	Author        MaterialAuthor   `json:"author"`
	Provenance    *Provenance      `json:"provenance,omitempty"`
	NoteFont      *NoteFont        `json:"noteFont,omitempty"`
	Embeds        []AnonymousEmbed `json:"embeds" nullable:"false"`
}

// AnonymousEmbed is a quiz or flashcard set embedded in a visible note, in the
// order the note references it. Questions hold the keys here, like
// AnonymousQuiz; the share handler sends learner views. Cards are written
// cards only. Provenance is the item's own, shown inside the embed.
type AnonymousEmbed struct {
	ID         string             `json:"id"`
	Kind       string             `json:"kind" enum:"quiz,flashcards"`
	Questions  json.RawMessage    `json:"questions,omitempty"`
	Cards      []materialdoc.Card `json:"cards,omitempty" nullable:"false"`
	Provenance *Provenance        `json:"provenance,omitempty"`
}

func (s *Store) AnonymousNote(ctx context.Context, id string) (AnonymousNote, error) {
	mt, err := s.anonymousMaterial(ctx, id, "note")
	if err != nil {
		return AnonymousNote{}, err
	}
	embeds, err := s.anonymousEmbeds(ctx, mt.ID, mt.Content)
	if err != nil {
		return AnonymousNote{}, err
	}
	sources := []*Provenance{}
	for _, embed := range embeds {
		if embed.Provenance != nil {
			sources = append(sources, embed.Provenance)
		}
	}
	return AnonymousNote{ID: mt.ID, HasCoverImage: mt.HasCoverImage, Description: mt.Description, Tags: mt.Tags, NoteFont: mt.NoteFont, Name: mt.Title, Privacy: mt.Privacy, Content: json.RawMessage(mt.Content), UpdatedAt: mt.UpdatedAt, Author: mt.Author,
		Provenance: WithEmbedSources(mt.Provenance, sources), Embeds: embeds}, nil
}

// anonymousEmbeds reads the note's own live embedded rows that its current
// content references. A reference to another note's row, or to a trashed
// one, is left out.
func (s *Store) anonymousEmbeds(ctx context.Context, noteID, content string) ([]AnonymousEmbed, error) {
	refs, err := materialdoc.ExtractMaterialRefs(content)
	if err != nil {
		return nil, err
	}
	embeds := []AnonymousEmbed{}
	if len(refs) == 0 {
		return embeds, nil
	}
	ids := make([]string, len(refs))
	for i, ref := range refs {
		ids[i] = ref.MaterialID
	}
	rows, err := s.pool.Query(ctx, `SELECT id, kind, content, provenance FROM materials
		WHERE parent_material_id=$1 AND id = ANY($2) AND trashed_at IS NULL AND kind IN ('quiz','flashcards')`, noteID, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	found := map[string]AnonymousEmbed{}
	for rows.Next() {
		var embed AnonymousEmbed
		var content string
		var provenance []byte
		if err := rows.Scan(&embed.ID, &embed.Kind, &content, &provenance); err != nil {
			return nil, err
		}
		if embed.Provenance, err = decodeProvenance(provenance); err != nil {
			return nil, err
		}
		if embed.Kind == "quiz" {
			embed.Questions, err = quizQuestions(content)
		} else {
			embed.Cards, err = writtenCards(content)
		}
		if err != nil {
			return nil, err
		}
		found[embed.ID] = embed
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, id := range ids {
		if embed, ok := found[id]; ok {
			embeds = append(embeds, embed)
			delete(found, id) // a row referenced twice is sent once
		}
	}
	return embeds, nil
}

// AnonymousNoteQuiz returns the full questions of quizID, a quiz embedded in
// the visible note noteID and referenced by its current content, for grading
// through the note's link.
func (s *Store) AnonymousNoteQuiz(ctx context.Context, noteID, quizID string) (json.RawMessage, error) {
	note, err := s.AnonymousNote(ctx, noteID)
	if err != nil {
		return nil, err
	}
	for _, embed := range note.Embeds {
		if embed.ID == quizID && embed.Kind == "quiz" {
			return embed.Questions, nil
		}
	}
	return nil, ErrNotFound
}

// AnonymousNoteAssetPath is AnonymousQuizAssetPath for a visible note: only an
// image the note's current content shows, or one an embedded quiz or written
// card of the note shows (owned by that quiz or set), can be read through its
// link.
func (s *Store) AnonymousNoteAssetPath(ctx context.Context, noteID, assetID string) (objectPath, contentType string, err error) {
	owner, err := s.anonymousNoteAssetOwner(ctx, noteID, assetID)
	if err != nil {
		return "", "", err
	}
	return s.anonymousAssetPath(ctx, owner, assetID)
}

// AnonymousNoteBoard is the board of a board asset a visible note's embedded
// quiz shows, as AnonymousNoteAssetPath admits it.
func (s *Store) AnonymousNoteBoard(ctx context.Context, noteID, assetID string) (json.RawMessage, error) {
	owner, err := s.anonymousNoteAssetOwner(ctx, noteID, assetID)
	if err != nil {
		return nil, err
	}
	return s.anonymousBoard(ctx, owner, assetID)
}

// anonymousNoteAssetOwner is the material whose asset a visible note shows:
// the note's own, or an embedded quiz's or written card's.
func (s *Store) anonymousNoteAssetOwner(ctx context.Context, noteID, assetID string) (string, error) {
	mt, err := s.anonymousMaterial(ctx, noteID, "note")
	if err != nil {
		return "", err
	}
	ids, err := materialdoc.EditorAssetIDs(mt.Content)
	if err != nil {
		return "", err
	}
	if slices.Contains(ids, assetID) {
		return noteID, nil
	}
	embeds, err := s.anonymousEmbeds(ctx, mt.ID, mt.Content)
	if err != nil {
		return "", err
	}
	for _, embed := range embeds {
		shown := slices.ContainsFunc(embed.Cards, func(c materialdoc.Card) bool { return c.ShowsPicture(assetID) })
		if embed.Kind == "quiz" {
			if shown, err = questionsShowAsset(embed.Questions, assetID); err != nil {
				return "", err
			}
		}
		if shown {
			return embed.ID, nil
		}
	}
	return "", ErrNotFound
}

// questionsShowAsset reports whether any of the full questions shows assetID,
// worked solutions included, so their images resolve after grading.
func questionsShowAsset(raw json.RawMessage, assetID string) (bool, error) {
	var list []map[string]any
	if err := json.Unmarshal(raw, &list); err != nil {
		return false, err
	}
	for _, q := range list {
		if slices.Contains(questions.AssetIDs(q), assetID) {
			return true, nil
		}
	}
	return false, nil
}

// AnonymousQuizAssetPath returns the object behind one of a visible quiz's
// images. The asset must belong to the quiz and appear in its current content,
// so a signed quiz link cannot be used to read any other editor asset.
func (s *Store) AnonymousQuizAssetPath(ctx context.Context, quizID, assetID string) (objectPath, contentType string, err error) {
	if err := s.anonymousQuizShows(ctx, quizID, assetID); err != nil {
		return "", "", err
	}
	return s.anonymousAssetPath(ctx, quizID, assetID)
}

// AnonymousQuizBoard is the board of a board asset a visible quiz shows (a
// canvas's or a drawn sample answer's), as AnonymousQuizAssetPath admits it.
func (s *Store) AnonymousQuizBoard(ctx context.Context, quizID, assetID string) (json.RawMessage, error) {
	if err := s.anonymousQuizShows(ctx, quizID, assetID); err != nil {
		return nil, err
	}
	return s.anonymousBoard(ctx, quizID, assetID)
}

// anonymousQuizShows refuses an asset a visible quiz's questions do not show.
func (s *Store) anonymousQuizShows(ctx context.Context, quizID, assetID string) error {
	quiz, err := s.AnonymousQuiz(ctx, quizID)
	if err != nil {
		return err
	}
	shown, err := questionsShowAsset(quiz.Questions, assetID)
	if err != nil {
		return err
	}
	if !shown {
		return ErrNotFound
	}
	return nil
}

// AnonymousFlashcardAssetPath is AnonymousQuizAssetPath for a visible set's
// card pictures, on either face: only a card a visitor studies can name the
// asset.
func (s *Store) AnonymousFlashcardAssetPath(ctx context.Context, setID, assetID string) (objectPath, contentType string, err error) {
	set, err := s.AnonymousFlashcards(ctx, setID)
	if err != nil {
		return "", "", err
	}
	if !slices.ContainsFunc(set.Cards, func(c materialdoc.Card) bool { return c.ShowsPicture(assetID) }) {
		return "", "", ErrNotFound
	}
	return s.anonymousAssetPath(ctx, setID, assetID)
}

func (s *Store) anonymousBoard(ctx context.Context, materialID, assetID string) (json.RawMessage, error) {
	var board json.RawMessage
	err := s.pool.QueryRow(ctx, `SELECT board FROM editor_assets
		WHERE id=$1 AND material_id=$2 AND purpose='board' AND status='ready' AND trashed_at IS NULL`,
		assetID, materialID).Scan(&board)
	if isNoRows(err) {
		return nil, ErrNotFound
	}
	return board, err
}

func (s *Store) anonymousAssetPath(ctx context.Context, materialID, assetID string) (objectPath, contentType string, err error) {
	err = s.pool.QueryRow(ctx, `SELECT object_path, content_type FROM editor_assets
		WHERE id=$1 AND material_id=$2 AND purpose <> 'board' AND status='ready' AND trashed_at IS NULL`, assetID, materialID).Scan(&objectPath, &contentType)
	if isNoRows(err) {
		return "", "", ErrNotFound
	}
	return objectPath, contentType, err
}

// AnonymousFilmFile is a film a signed-out visitor may play: its object, its
// display settings and its first-frame thumbnail ("" when it has none).
type AnonymousFilmFile struct {
	Path         string
	Display      *FilmDisplay
	ThumbnailKey string
}

// AnonymousNoteFilm resolves a film a visible note links now: one of its
// top-level film blocks, or a face of a written card of a set it embeds.
func (s *Store) AnonymousNoteFilm(ctx context.Context, noteID, fileID string) (AnonymousFilmFile, error) {
	mt, err := s.anonymousMaterial(ctx, noteID, "note")
	if err != nil {
		return AnonymousFilmFile{}, err
	}
	films, err := materialdoc.NoteFilmFileIDs(mt.Content)
	if err != nil {
		return AnonymousFilmFile{}, err
	}
	if !slices.Contains(films, fileID) {
		embeds, err := s.anonymousEmbeds(ctx, mt.ID, mt.Content)
		if err != nil {
			return AnonymousFilmFile{}, err
		}
		if !slices.ContainsFunc(embeds, func(e AnonymousEmbed) bool { return e.showsFilm(fileID) }) {
			return AnonymousFilmFile{}, ErrNotFound
		}
	}
	return s.anonymousFilm(ctx, noteID, "note", fileID)
}

// AnonymousFlashcardFilm resolves a film a written card of a visible set links
// on either face.
func (s *Store) AnonymousFlashcardFilm(ctx context.Context, setID, fileID string) (AnonymousFilmFile, error) {
	set, err := s.AnonymousFlashcards(ctx, setID)
	if err != nil {
		return AnonymousFilmFile{}, err
	}
	if !cardsShowFilm(set.Cards, fileID) {
		return AnonymousFilmFile{}, ErrNotFound
	}
	return s.anonymousFilm(ctx, setID, "flashcards", fileID)
}

func (s *Store) AnonymousQuizFilm(ctx context.Context, quizID, fileID string) (AnonymousFilmFile, error) {
	quiz, err := s.AnonymousQuiz(ctx, quizID)
	if err != nil {
		return AnonymousFilmFile{}, err
	}
	if !questionsShowFilm(quiz.Questions, fileID) {
		return AnonymousFilmFile{}, ErrNotFound
	}
	return s.anonymousFilm(ctx, quizID, "quiz", fileID)
}

func (e AnonymousEmbed) showsFilm(fileID string) bool {
	return cardsShowFilm(e.Cards, fileID) || questionsShowFilm(e.Questions, fileID)
}

// Only a visible question block grants playback, never an answer or solution.
func questionsShowFilm(raw json.RawMessage, fileID string) bool {
	if len(raw) == 0 || fileID == "" {
		return false
	}
	type block struct{ Type, FileID string }
	type section struct{ Blocks []block }
	type question struct {
		Stem          []block
		Groups, Parts []section
	}
	var qs []question
	if json.Unmarshal(raw, &qs) != nil {
		return false
	}
	match := func(b block) bool { return b.Type == "film" && b.FileID == fileID }
	sectionMatch := func(s section) bool { return slices.ContainsFunc(s.Blocks, match) }
	return slices.ContainsFunc(qs, func(q question) bool {
		return slices.ContainsFunc(q.Stem, match) || slices.ContainsFunc(q.Groups, sectionMatch) || slices.ContainsFunc(q.Parts, sectionMatch)
	})
}

// MaterialFilm resolves a shared film by the item's
// kind, for a signed-in reader the caller checked may view materialID (Epo
// 2026-12-18): the same checks, view access in place of the share token. A set
// embedded in a note plays only its own written cards' films, while its
// visible note references it (Epo 2026-12-18, "Tighten embedded sets").
func (s *Store) MaterialFilm(ctx context.Context, materialID, fileID string) (AnonymousFilmFile, error) {
	var kind, parentID string
	err := s.pool.QueryRow(ctx, `SELECT kind, COALESCE(parent_material_id,'') FROM materials WHERE id=$1`, materialID).Scan(&kind, &parentID)
	switch {
	case isNoRows(err):
		return AnonymousFilmFile{}, ErrNotFound
	case err != nil:
		return AnonymousFilmFile{}, err
	case parentID != "":
		return s.embeddedMaterialFilm(ctx, parentID, materialID, fileID)
	case kind == "note":
		return s.AnonymousNoteFilm(ctx, materialID, fileID)
	case kind == "quiz":
		return s.AnonymousQuizFilm(ctx, materialID, fileID)
	case kind == "flashcards":
		return s.AnonymousFlashcardFilm(ctx, materialID, fileID)
	}
	return AnonymousFilmFile{}, ErrNotFound
}

// embeddedMaterialFilm is a film on a card or question in an item the visible
// note noteID embeds and references now.
func (s *Store) embeddedMaterialFilm(ctx context.Context, noteID, setID, fileID string) (AnonymousFilmFile, error) {
	mt, err := s.anonymousMaterial(ctx, noteID, "note")
	if err != nil {
		return AnonymousFilmFile{}, err
	}
	embeds, err := s.anonymousEmbeds(ctx, mt.ID, mt.Content)
	if err != nil {
		return AnonymousFilmFile{}, err
	}
	if !slices.ContainsFunc(embeds, func(e AnonymousEmbed) bool { return e.ID == setID && e.showsFilm(fileID) }) {
		return AnonymousFilmFile{}, ErrNotFound
	}
	return s.anonymousFilm(ctx, noteID, "note", fileID)
}

func cardsShowFilm(cards []materialdoc.Card, fileID string) bool {
	return slices.ContainsFunc(cards, func(c materialdoc.Card) bool { return c.ShowsFilm(fileID) })
}

// anonymousFilm reads a ready, untrashed film owned by the still visible
// material's owner, never a member's submission or a bank question's film. As
// in a file clone, a workspace file's owner is the workspace owner, not its
// payer.
func (s *Store) anonymousFilm(ctx context.Context, materialID, kind, fileID string) (AnonymousFilmFile, error) {
	var film AnonymousFilmFile
	err := s.pool.QueryRow(ctx, `SELECT f.blob_path, f.film_display, COALESCE(f.thumbnail_key,'')
		FROM files f LEFT JOIN workspaces w ON w.id=f.workspace_id
		WHERE f.id=$3 AND f.kind='film' AND f.status='ready' AND f.trashed_at IS NULL
		AND f.submission_position IS NULL AND f.bank_question_id IS NULL AND COALESCE(f.blob_path,'') <> ''
		AND EXISTS (SELECT 1`+anonymousMaterialFrom+`
			AND m.owner_user_id=COALESCE(w.user_id, f.user_id))`,
		materialID, kind, fileID).Scan(&film.Path, &film.Display, &film.ThumbnailKey)
	if isNoRows(err) {
		return AnonymousFilmFile{}, ErrNotFound
	}
	return film, err
}
