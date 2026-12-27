package httpapi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Signed-out visitors reach standalone link/public quizzes, flashcard sets and
// notes through signed share tokens. The site Worker verifies the token at the edge
// and caches these responses; Go verifies it again because the API hostname is
// public. Responses are no-store here so only the Worker decides caching.

type shareTokenInput struct {
	Token string `path:"token"`
}
type anonymousAssetInput struct {
	Token   string `path:"token"`
	AssetID string `path:"assetId"`
}

type anonymousQuizOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         store.AnonymousQuiz
}
type anonymousFlashcardsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         store.AnonymousFlashcards
}
type anonymousNoteOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         store.AnonymousNote
}

// AnonymousAsset is a short-lived URL the Worker fetches once and caches.
type AnonymousAsset struct {
	ModelURL    string    `json:"modelUrl,omitempty"`
	URL         string    `json:"url"`
	ContentType string    `json:"contentType"`
	ExpiresAt   time.Time `json:"expiresAt"`
}
type anonymousAssetOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AnonymousAsset
}

type publicCoverInput struct {
	Kind  string `path:"kind" enum:"workspaces,notes,quizzes,flashcards"`
	Token string `path:"token" maxLength:"128"`
}

func (a *api) getPublicCover(ctx context.Context, in *publicCoverInput) (*anonymousAssetOutput, error) {
	id, ok := a.s.VerifyShareToken(in.Token)
	if !ok {
		return nil, huma.Error404NotFound("not found")
	}
	path, contentType, err := a.s.PublicCover(ctx, id, in.Kind)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousAsset(ctx, path, contentType)
}

func (a *api) registerAnonymousMaterials(api huma.API) {
	reg(api, http.MethodGet, "/api/public/{kind}/{token}/images/cover", "getPublicCover", "Sharing", "Get a shared page’s current banner image URL", http.StatusOK, a.getPublicCover)
	reg(api, http.MethodGet, "/api/public/quizzes/{token}", "getAnonymousQuiz", "Sharing", "Get a shared quiz for signed-out visitors", http.StatusOK, a.getAnonymousQuiz)
	reg(api, http.MethodGet, "/api/public/quizzes/{token}/assets/{assetId}", "getAnonymousQuizAsset", "Sharing", "Get a shared quiz image URL", http.StatusOK, a.getAnonymousQuizAsset)
	reg(api, http.MethodGet, "/api/public/flashcards/{token}", "getAnonymousFlashcards", "Sharing", "Get a shared flashcard set for signed-out visitors", http.StatusOK, a.getAnonymousFlashcards)
	reg(api, http.MethodGet, "/api/public/flashcards/{token}/assets/{assetId}", "getAnonymousFlashcardAsset", "Sharing", "Get a shared flashcard image URL", http.StatusOK, a.getAnonymousFlashcardAsset)
	reg(api, http.MethodGet, "/api/public/notes/{token}", "getAnonymousNote", "Sharing", "Get a shared note for signed-out visitors", http.StatusOK, a.getAnonymousNote)
	reg(api, http.MethodGet, "/api/public/notes/{token}/assets/{assetId}", "getAnonymousNoteAsset", "Sharing", "Get a shared note image URL", http.StatusOK, a.getAnonymousNoteAsset)
	reg(api, http.MethodGet, "/api/public/notes/{token}/films/{fileId}", "getAnonymousNoteFilm", "Sharing", "Get a film a shared note shows", http.StatusOK, a.getAnonymousNoteFilm)
	reg(api, http.MethodGet, "/api/public/flashcards/{token}/films/{fileId}", "getAnonymousFlashcardFilm", "Sharing", "Get a film a shared set’s card shows", http.StatusOK, a.getAnonymousFlashcardFilm)
	reg(api, http.MethodGet, "/api/public/quizzes/{token}/films/{fileId}", "getAnonymousQuizFilm", "Sharing", "Get a film a shared quiz question shows", http.StatusOK, a.getAnonymousQuizFilm)
	reg(api, http.MethodGet, "/api/materials/{id}/films/{fileId}", "getMaterialFilm", "Sharing", "Get a film an item shows, for a signed-in reader who may view the item", http.StatusOK, a.getMaterialFilm)
	reg(api, http.MethodPost, "/api/materials/{id}/films", "linkMaterialFilms", "Sharing", "Link films the caller puts in a quiz, set or canvas they edit: ones they manage then play for whoever opens it", http.StatusNoContent, a.linkMaterialFilms)
	reg(api, http.MethodGet, "/api/assignments/{id}/films/{fileId}", "getAssignmentFilm", "Assignments", "Get a film a graded quiz’s questions show, for its staff and members who started it", http.StatusOK, a.getAssignmentFilm)
	reg(api, http.MethodGet, "/api/public/quizzes/{token}/boards/{assetId}", "getAnonymousQuizBoard", "Sharing", "Get a board a shared quiz shows, as board JSON", http.StatusOK, a.getAnonymousQuizBoard)
	reg(api, http.MethodGet, "/api/public/notes/{token}/boards/{assetId}", "getAnonymousNoteBoard", "Sharing", "Get a board a shared note's embedded quiz shows, as board JSON", http.StatusOK, a.getAnonymousNoteBoard)
	a.registerAnonymousGrading(api)
}

// sharedMaterialID returns the id a share token signs; forged tokens are 404.
// The store query then requires a standalone material of the route's kind.
func (a *api) sharedMaterialID(token string) (string, error) {
	id, ok := a.s.VerifyShareToken(token)
	if !ok {
		return "", huma.Error404NotFound("not found")
	}
	return id, nil
}

func (a *api) getAnonymousQuiz(ctx context.Context, in *shareTokenInput) (*anonymousQuizOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	quiz, err := a.s.AnonymousQuiz(ctx, id)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	if quiz.Questions, err = learnerQuestions(quiz.Questions); err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return &anonymousQuizOutput{CacheControl: "no-store", Body: quiz}, nil
}

// learnerQuestions makes stored questions answer-free: visitors take the quiz.
// The image routes still check against the full content, so solution images
// resolve once an answer is checked.
func learnerQuestions(raw json.RawMessage) (json.RawMessage, error) {
	qs, err := decodeStoredQuestions(raw)
	if err != nil {
		return nil, err
	}
	views, err := questions.LearnerViews(qs)
	if err != nil {
		return nil, unreadableQuestion(err)
	}
	return json.Marshal(views)
}

func (a *api) getAnonymousFlashcards(ctx context.Context, in *shareTokenInput) (*anonymousFlashcardsOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	set, err := a.s.AnonymousFlashcards(ctx, id)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return &anonymousFlashcardsOutput{CacheControl: "no-store", Body: set}, nil
}

func (a *api) getAnonymousNote(ctx context.Context, in *shareTokenInput) (*anonymousNoteOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	note, err := a.s.AnonymousNote(ctx, id)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	for i, embed := range note.Embeds {
		if embed.Kind != "quiz" {
			continue
		}
		if note.Embeds[i].Questions, err = learnerQuestions(embed.Questions); err != nil {
			return nil, storedContentError(ctx, embed.ID, err)
		}
	}
	return &anonymousNoteOutput{CacheControl: "no-store", Body: note}, nil
}

func (a *api) getAnonymousNoteAsset(ctx context.Context, in *anonymousAssetInput) (*anonymousAssetOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	objectPath, contentType, err := a.s.AnonymousNoteAssetPath(ctx, id, in.AssetID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return a.signedAnonymousAsset(ctx, objectPath, contentType)
}

// getAnonymousQuizBoard answers a board a shared quiz shows (a canvas's or a
// drawn sample answer's) to the site Worker, which caches it as it caches
// images (workers/site/public.ts).
func (a *api) getAnonymousQuizBoard(ctx context.Context, in *anonymousAssetInput) (*boardOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	board, err := a.s.AnonymousQuizBoard(ctx, id, in.AssetID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return &boardOutput{Body: board}, nil
}

// getAnonymousNoteBoard is getAnonymousQuizBoard for a quiz a shared note
// embeds.
func (a *api) getAnonymousNoteBoard(ctx context.Context, in *anonymousAssetInput) (*boardOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	board, err := a.s.AnonymousNoteBoard(ctx, id, in.AssetID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return &boardOutput{Body: board}, nil
}

func (a *api) getAnonymousQuizAsset(ctx context.Context, in *anonymousAssetInput) (*anonymousAssetOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	objectPath, contentType, err := a.s.AnonymousQuizAssetPath(ctx, id, in.AssetID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return a.signedAnonymousAsset(ctx, objectPath, contentType)
}

func (a *api) getAnonymousFlashcardAsset(ctx context.Context, in *anonymousAssetInput) (*anonymousAssetOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	objectPath, contentType, err := a.s.AnonymousFlashcardAssetPath(ctx, id, in.AssetID)
	if err != nil {
		return nil, storedContentError(ctx, id, err)
	}
	return a.signedAnonymousAsset(ctx, objectPath, contentType)
}

// signedAnonymousAsset hands the site Worker a short-lived link to the image.
func (a *api) signedAnonymousAsset(ctx context.Context, objectPath, contentType string) (*anonymousAssetOutput, error) {
	if a.blob == nil {
		return nil, hErr(errors.New("blob store not configured"))
	}
	signed, err := a.blob.PresignGetWithExpiry(ctx, objectPath)
	if err != nil {
		return nil, hErr(err)
	}
	var modelURL string
	if key := imagecheck.ModelKey(objectPath); key != "" {
		link, err := a.blob.PresignGetWithExpiry(ctx, key)
		if err != nil {
			return nil, hErr(err)
		}
		modelURL = link.URL
	}
	return &anonymousAssetOutput{CacheControl: "no-store", Body: AnonymousAsset{ModelURL: modelURL,
		URL: signed.URL, ContentType: contentType, ExpiresAt: signed.ExpiresAt,
	}}, nil
}

type anonymousFilmInput struct {
	Token  string `path:"token"`
	FileID string `path:"fileId"`
}

// AnonymousFilm is a film a signed-out visitor plays: a short-lived link to
// it, and an hour-stable link to its first-frame thumbnail, which a card shows
// with a play button.
type AnonymousFilm struct {
	URL          string             `json:"url"`
	FilmDisplay  *store.FilmDisplay `json:"filmDisplay,omitempty"`
	ThumbnailURL *string            `json:"thumbnailUrl,omitempty" doc:"Hour-stable presigned GET of the film's first frame; absent when it has none"`
}

type anonymousFilmOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AnonymousFilm
}

// Resolve on demand. A cached page never holds a film's temporary read URL.
func (a *api) getAnonymousNoteFilm(ctx context.Context, in *anonymousFilmInput) (*anonymousFilmOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	film, err := a.s.AnonymousFilm(ctx, id, "note", in.FileID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousFilm(ctx, film)
}

// getAnonymousFlashcardFilm is getAnonymousNoteFilm for a shared set's cards.
func (a *api) getAnonymousFlashcardFilm(ctx context.Context, in *anonymousFilmInput) (*anonymousFilmOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	film, err := a.s.AnonymousFilm(ctx, id, "flashcards", in.FileID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousFilm(ctx, film)
}

func (a *api) getAnonymousQuizFilm(ctx context.Context, in *anonymousFilmInput) (*anonymousFilmOutput, error) {
	id, err := a.sharedMaterialID(in.Token)
	if err != nil {
		return nil, err
	}
	film, err := a.s.AnonymousFilm(ctx, id, "quiz", in.FileID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousFilm(ctx, film)
}

type materialFilmInput struct {
	ID     string `path:"id"`
	FileID string `path:"fileId"`
}

// getMaterialFilm plays a film an item shows for a signed-in reader who may
// view the item, even without access to the film's file or workspace, as a
// signed-out visitor plays it (Epo 2026-12-18, 2026-12-24).
func (a *api) getMaterialFilm(ctx context.Context, in *materialFilmInput) (*anonymousFilmOutput, error) {
	if _, err := a.s.MaterialEffectiveRole(ctx, userID(ctx), in.ID); err != nil {
		return nil, hErr(err)
	}
	film, err := a.s.MaterialFilm(ctx, in.ID, in.FileID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousFilm(ctx, film)
}

// getAssignmentFilm is getMaterialFilm for a graded quiz's frozen questions.
func (a *api) getAssignmentFilm(ctx context.Context, in *materialFilmInput) (*anonymousFilmOutput, error) {
	film, err := a.s.AssignmentFilm(ctx, userID(ctx), in.ID, in.FileID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.signedAnonymousFilm(ctx, film)
}

type linkFilmsInput struct {
	ID   string `path:"id"`
	Body struct {
		FileIDs []string `json:"fileIds" minItems:"1" maxItems:"100" nullable:"false"`
	}
}

func (a *api) linkMaterialFilms(ctx context.Context, in *linkFilmsInput) (*struct{}, error) {
	if err := a.requireAccountEdit(ctx); err != nil {
		return nil, err
	}
	return nil, hErr(a.s.LinkFilms(ctx, userID(ctx), in.ID, in.Body.FileIDs))
}

func (a *api) signedAnonymousFilm(ctx context.Context, film store.ItemFilmFile) (*anonymousFilmOutput, error) {
	if a.blob == nil {
		return nil, hErr(errors.New("blob store not configured"))
	}
	signed, err := a.blob.PresignGetWithExpiry(ctx, film.Path)
	if err != nil {
		return nil, hErr(err)
	}
	thumbnail, err := a.thumbnailURL(ctx, film.ThumbnailKey)
	if err != nil {
		return nil, hErr(err)
	}
	return &anonymousFilmOutput{CacheControl: "no-store", Body: AnonymousFilm{URL: signed.URL, FilmDisplay: film.Display, ThumbnailURL: thumbnail}}, nil
}
