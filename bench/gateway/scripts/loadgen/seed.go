package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Files, embeds, trash and review history, added the way the browser adds
// them: uploads straight to the bucket (src/api/directUpload.ts),
// Office thumbnails as the editors capture them, images through a note's
// editor, deletes into the trash and finished review sessions. PDF thumbnails
// come from ingest, which the bench does not run: thumbs.sql sets them as the
// ingest worker does.

type fixtures struct{ pdf, docx, webp, png []byte }

func loadFixtures() fixtures {
	read := func(name string) []byte {
		raw, err := os.ReadFile(filepath.Join("/fixtures", name))
		if err != nil {
			log.Fatal(err)
		}
		return raw
	}
	return fixtures{read("lecture.pdf"), read("report.docx"), read("thumbnail.webp"), read("figure.png")}
}

// isHeavy marks one user in a hundred as the kind who fills the lists past
// several pages.
func isHeavy(i int) bool { return i%100 == 0 }

// uploadStart is a create's answer: the presigned PUT, or the file a client
// id already made; errors is a refusal's codes.
type uploadStart struct {
	UploadID string            `json:"uploadId"`
	URL      string            `json:"url"`
	Headers  map[string]string `json:"headers"`
	File     json.RawMessage   `json:"file"`
	Errors   []struct {
		Message string `json:"message"`
		Value   struct {
			WaitMS int64 `json:"waitMs"`
		} `json:"value"`
	} `json:"errors"`
}

// upload sends one file as the browser does (src/api/directUpload.ts): a
// create carrying its metadata, sent again after the wait an upload past the
// upload class is told; the bytes PUT to the link it answers, without the
// session's token (an empty file has none); then the complete.
func (u *user) upload(ctx context.Context, base, label string, metadata map[string]any, data []byte, out any) error {
	var start uploadStart
	for {
		start = uploadStart{}
		if err := u.call(ctx, http.MethodPost, base, label, metadata, &start,
			http.StatusOK, http.StatusCreated, http.StatusTooManyRequests); err != nil {
			return err
		}
		if len(start.Errors) == 0 {
			break
		}
		if start.Errors[0].Message != "upload_wait" {
			return fmt.Errorf("POST %s: %s", base, start.Errors[0].Message)
		}
		u.sleep(ctx, time.Duration(start.Errors[0].Value.WaitMS)*time.Millisecond)
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	switch {
	case start.UploadID != "":
	case start.File != nil && out != nil:
		return json.Unmarshal(start.File, out)
	default:
		// A skipped route, or a reused file nobody reads.
		return nil
	}
	if start.URL != "" {
		if err := u.putToBucket(ctx, start, data); err != nil {
			return err
		}
	}
	return u.call(ctx, http.MethodPost, base+"/"+url.PathEscape(start.UploadID)+"/complete", label+"/{uploadId}/complete",
		nil, out, http.StatusOK, http.StatusCreated)
}

// putToBucket sends an upload's bytes to its presigned link with the headers
// it signs, recorded as one route.
func (u *user) putToBucket(ctx context.Context, start uploadStart, data []byte) error {
	link := start.URL
	if strings.HasPrefix(link, "/") {
		link = u.target + link
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, link, bytes.NewReader(data))
	if err != nil {
		return err
	}
	for name, value := range start.Headers {
		req.Header.Set(name, value)
	}
	started := time.Now()
	res, err := u.api.Do(req)
	if err != nil {
		u.rec.record("PUT bucket", time.Since(started), "transport")
		return err
	}
	_, _ = io.Copy(io.Discard, res.Body)
	_ = res.Body.Close()
	if res.StatusCode != http.StatusOK {
		kind := fmt.Sprintf("status %d", res.StatusCode)
		u.rec.record("PUT bucket", time.Since(started), kind)
		return fmt.Errorf("PUT bucket: %d", res.StatusCode)
	}
	u.rec.record("PUT bucket", time.Since(started), "")
	return nil
}

type source struct {
	name, kind, contentType string
	data                    []byte
	office                  bool
}

// source n is a PDF, or every third one a DOCX.
func (f fixtures) source(n int) source {
	if n%3 == 2 {
		return source{fmt.Sprintf("Handout %03d.docx", n), "doc",
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document", f.docx, true}
	}
	return source{fmt.Sprintf("Lecture %03d.pdf", n), "pdf", "application/pdf", f.pdf, false}
}

// addSources uploads count store-only files numbered from first, in
// submissions of at most 20 (the plan's files per upload), and captures each
// Office file's thumbnail as its editor would.
func (u *user) addSources(ctx context.Context, f fixtures, ws string, first, count int) error {
	for start := 0; start < count; start += 20 {
		n := min(20, count-start)
		batch := randomID()
		for k := range n {
			src := f.source(first + start + k)
			meta := map[string]any{
				"batchId": batch, "batchTotal": n, "topicId": nil, "topicName": nil,
				"contentType": src.contentType, "kind": src.kind, "name": src.name,
				"parseMode": "none", "sizeBytes": len(src.data),
			}
			var file struct {
				ID string `json:"id"`
			}
			if err := u.upload(ctx, "/api/workspaces/"+ws+"/sources/uploads", "/api/workspaces/{id}/sources/uploads",
				meta, src.data, &file); err != nil {
				return err
			}
			if src.office {
				if err := u.callRaw(ctx, http.MethodPost, "/api/files/"+file.ID+"/thumbnail", "/api/files/{id}/thumbnail",
					"image/webp", f.webp, nil, http.StatusNoContent); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func (u *user) workspaceIDs(ctx context.Context) ([]string, error) {
	var list []struct {
		ID string `json:"id"`
	}
	if err := u.call(ctx, http.MethodGet, workspaceList, "/api/workspaces", nil, &list); err != nil {
		return nil, err
	}
	ids := make([]string, len(list))
	for i, w := range list {
		ids[i] = w.ID
	}
	return ids, nil
}

type workspaceFile struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
}

func (u *user) workspaceFiles(ctx context.Context, ws string) ([]workspaceFile, error) {
	var files []workspaceFile
	err := u.call(ctx, http.MethodGet, "/api/workspaces/"+ws+"/files", "/api/workspaces/{id}/files", nil, &files)
	return files, err
}

func (u *user) workspaceMaterials(ctx context.Context, ws string) ([]material, error) {
	var items []material
	err := u.call(ctx, http.MethodGet, "/api/workspaces/"+ws+"/materials", "/api/workspaces/{id}/materials", nil, &items)
	return items, err
}

// seedFiles gives every user three files in each workspace, and a heavy user
// the rest of seedHeavy.
func (u *user) seedFiles(ctx context.Context, f fixtures, heavy bool) error {
	spaces, err := u.workspaceIDs(ctx)
	if err != nil {
		return err
	}
	for _, ws := range spaces {
		if err := u.addSources(ctx, f, ws, 0, 3); err != nil {
			return err
		}
	}
	if heavy {
		return u.seedHeavy(ctx, f)
	}
	return nil
}

// seedHeavy fills a user's lists past several pages within the Free plan's
// caps: seven workspaces of 100 files and 50 more notes each, 150 quiz
// attempts, 40 finished review sessions, 150 images in one note, and 60 files
// and 60 notes in the trash.
func (u *user) seedHeavy(ctx context.Context, f fixtures) error {
	for i := range 5 {
		if err := u.call(ctx, http.MethodPost, "/api/workspaces", "/api/workspaces",
			map[string]string{"name": fmt.Sprintf("Course %d", i+1)}, nil, http.StatusCreated); err != nil {
			return err
		}
	}
	spaces, err := u.workspaceIDs(ctx)
	if err != nil {
		return err
	}
	for _, ws := range spaces {
		files, err := u.workspaceFiles(ctx, ws)
		if err != nil {
			return err
		}
		if err := u.addSources(ctx, f, ws, len(files), 100-len(files)); err != nil {
			return err
		}
		for k := range 50 {
			if err := u.call(ctx, http.MethodPost, "/api/workspaces/"+ws+"/materials", "/api/workspaces/{id}/materials",
				noteBody(fmt.Sprintf("Week %02d %s", k+1, randomID()[:6])), nil, http.StatusCreated); err != nil {
				return err
			}
		}
	}
	return u.seedHistory(ctx, f)
}

// seedHistory tops a heavy user's history up to its seeded size: 150 quiz
// attempts, 150 images in one note, 40 finished review sessions, and 60 files
// and 60 notes of the last workspace in the trash. It counts what is there
// first, so a run that stopped part way can be repeated.
func (u *user) seedHistory(ctx context.Context, f fixtures) error {
	spaces, err := u.workspaceIDs(ctx)
	if err != nil {
		return err
	}
	var quizID, noteID string
	var decks []string
	for _, ws := range spaces {
		all, err := u.workspaceMaterials(ctx, ws)
		if err != nil {
			return err
		}
		for _, m := range all {
			switch {
			case m.Kind == "quiz" && quizID == "":
				quizID = m.ID
			case m.Kind == "note" && noteID == "":
				noteID = m.ID
			case m.Kind == "flashcards":
				decks = append(decks, ws)
			}
		}
	}
	attempts, err := u.countOffset(ctx, "/api/attempts")
	if err != nil {
		return err
	}
	if quizID != "" && attempts < 150 {
		var quiz quizBody
		if err := u.call(ctx, http.MethodGet, "/api/quizzes/"+quizID, "/api/quizzes/{id}", nil, &quiz); err != nil {
			return err
		}
		for range 150 - attempts {
			if err := quiz.check(ctx, u, quizID, time.Now().UTC(), nil); err != nil {
				return err
			}
		}
	}
	// The Files page's list holds the note's images among its image files.
	var images struct {
		Items []struct {
			Type string `json:"type"`
		} `json:"items"`
	}
	if err := u.call(ctx, http.MethodGet, "/api/items?kind=image&limit=100", "/api/items kind=image", nil, &images); err != nil {
		return err
	}
	embeds := 0
	for _, item := range images.Items {
		if item.Type == "embed" {
			embeds++
		}
	}
	if embeds == 0 {
		for k := range 150 {
			name := fmt.Sprintf("figure-%03d.png", k)
			meta := map[string]any{"contentType": "image/png", "name": name, "purpose": "image", "sizeBytes": len(f.png)}
			if err := u.upload(ctx, "/api/materials/"+noteID+"/editor-assets/uploads", "/api/materials/{id}/editor-assets/uploads",
				meta, f.png, nil); err != nil {
				return err
			}
		}
	}
	reviews, err := u.countOffset(ctx, "/api/review/sessions")
	if err != nil {
		return err
	}
	for k := range max(0, 40-reviews) {
		if err := u.finishReview(ctx, decks[k%len(decks)]); err != nil {
			return err
		}
	}
	var trash struct {
		Items []json.RawMessage `json:"items"`
	}
	if err := u.call(ctx, http.MethodGet, "/api/trash", "/api/trash", nil, &trash); err != nil {
		return err
	}
	if len(trash.Items) > 0 {
		return nil
	}
	last := spaces[len(spaces)-1]
	files, err := u.workspaceFiles(ctx, last)
	if err != nil {
		return err
	}
	for _, file := range files[:min(60, len(files))] {
		if err := u.call(ctx, http.MethodDelete, "/api/files/"+file.ID, "/api/files/{id}", nil, nil, http.StatusNoContent); err != nil {
			return err
		}
	}
	items, err := u.workspaceMaterials(ctx, last)
	if err != nil {
		return err
	}
	trashed := 0
	for _, m := range items {
		if m.Kind != "note" || trashed == 60 {
			continue
		}
		if err := u.call(ctx, http.MethodDelete, "/api/materials/"+m.ID, "/api/materials/{id}", nil, nil, http.StatusNoContent); err != nil {
			return err
		}
		trashed++
	}
	return nil
}

// countOffset counts the rows of one of Learning's offset-paged lists.
func (u *user) countOffset(ctx context.Context, path string) (int, error) {
	total := 0
	for {
		var page struct {
			Items []json.RawMessage `json:"items"`
			More  bool              `json:"more"`
		}
		if err := u.call(ctx, http.MethodGet, path+"?limit=100&offset="+strconv.Itoa(total), path, nil, &page); err != nil {
			return 0, err
		}
		total += len(page.Items)
		if !page.More {
			return total, nil
		}
	}
}

// finishReview runs one review session of the workspace as Learning does
// (src/routes/ReviewSession.tsx): the batch the gateway hands out, answers to
// up to five of its items under the browser's session reference (a rating
// per card, a graded check per question), then finish.
func (u *user) finishReview(ctx context.Context, ws string) error {
	var session struct {
		TopicID  string          `json:"topicId"`
		Evidence json.RawMessage `json:"evidence"`
		Group    string          `json:"group"`
		Mode     string          `json:"mode"`
		Items    []struct {
			ItemID     string `json:"itemId"`
			MaterialID string `json:"materialId"`
			Kind       string `json:"kind"`
			Question   struct {
				Parts []struct {
					ID string `json:"id"`
				} `json:"parts"`
			} `json:"question"`
		} `json:"items"`
	}
	if err := u.call(ctx, http.MethodGet, "/api/workspaces/"+ws+"/review?group=workspace", "/api/workspaces/{id}/review", nil, &session); err != nil {
		return err
	}
	if len(session.Items) == 0 {
		return fmt.Errorf("review of %s handed out nothing", ws)
	}
	refItems := make([]map[string]string, len(session.Items))
	for i, it := range session.Items {
		refItems[i] = map[string]string{"itemId": it.ItemID, "materialId": it.MaterialID}
	}
	ref := map[string]any{"id": randomID(), "group": session.Group, "items": refItems, "workspaceId": ws}
	if session.Mode != "" {
		ref["mode"] = session.Mode
	}
	if session.TopicID != "" {
		ref["topicId"] = session.TopicID
	}
	if len(session.Evidence) > 0 && string(session.Evidence) != "null" {
		ref["evidence"] = session.Evidence
	}
	for _, it := range session.Items[:min(5, len(session.Items))] {
		if it.Kind == "card" {
			if err := u.call(ctx, http.MethodPost, "/api/review/ratings", "/api/review/ratings", map[string]any{
				"itemId": it.ItemID, "materialId": it.MaterialID, "rating": 1 + u.rng.IntN(4), "session": ref,
			}, nil, http.StatusNoContent); err != nil {
				return err
			}
			continue
		}
		answers := map[string]any{}
		for _, part := range it.Question.Parts {
			answers[part.ID] = u.rng.IntN(2) == 0
		}
		if err := u.call(ctx, http.MethodPost, "/api/review/check", "/api/review/check", map[string]any{
			"answers": answers, "itemId": it.ItemID, "materialId": it.MaterialID, "session": ref,
		}, nil); err != nil {
			return err
		}
	}
	return u.call(ctx, http.MethodPost, "/api/review/sessions/"+ref["id"].(string)+"/finish", "/api/review/sessions/{id}/finish", nil, nil, http.StatusNoContent)
}
