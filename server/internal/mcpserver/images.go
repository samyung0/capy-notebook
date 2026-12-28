package mcpserver

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"strings"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/assetthumb"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// An attempt's images (todo-mcp.md §5 row 23 and its Build notes): the
// question's figures as AI marking sends them, a drawn answer's picture (the
// marking image its browser made, kept with the attempt under any marking, Epo
// 2026-12-02), and a paper's pages rendered as /paper renders them.
// The attempt route admitted the read first; these are its own objects only:
// a figure must be its assignment's stored image, a drawing its attempt's.

// Blob is the app's bucket: an attempt's images and a question canvas's
// board are read from it, the canvases an agent draws stored in it, and a
// question canvas's picture linked from it as thumbnails are
// (PresignStableGet, the same link all hour).
type Blob interface {
	Open(ctx context.Context, path string) (io.ReadCloser, error)
	PutObjectOnce(ctx context.Context, key string, body io.ReadSeeker, contentType, cacheControl string) (string, error)
	Delete(ctx context.Context, path string) error
	PresignStableGet(ctx context.Context, path string) (string, error)
}

// figureEdge and figureQuality are a question image as the grader is sent it
// (httpapi's question_figures.go).
const (
	figureEdge    = 1568
	figureQuality = 85
	// figureReadMax bounds a stored figure read, as the grader's does.
	figureReadMax = 20 << 20
)

// pendingImage is one image an attempt question shows, read once its page is
// known.
type pendingImage struct {
	shown shownImage
	// assignmentID is a figure's assignment, whose stored image it must be;
	// key and mime are a drawing's kept picture, which drawing says follows
	// once read.
	assignmentID string
	key, mime    string
	drawing      *drawnAnswer
}

// showImages reads q's images and puts them after the JSON, each named in
// out.Images. A figure that is not its assignment's ready image is left out
// (its JSON names it); one that cannot be read, or a drawing's image that
// cannot, is left out and named in out.Unreadable, the rest of the read
// going on. A drawing with no stored picture has no pending image: no server
// render of a drawing exists, so its part says image false.
func (t *tools) showImages(ctx context.Context, c *call, out *getAssignmentOut, q *attemptQuestion) error {
	if len(q.images) > 0 && t.blob == nil {
		return errors.New("mcpserver: no blob store for an attempt's images")
	}
	for _, image := range q.images {
		var data []byte
		var mime string
		var err error
		switch image.shown.Kind {
		case "figure":
			asset, getErr := t.store.GetEditorAsset(ctx, image.shown.AssetID)
			if errors.Is(getErr, store.ErrNotFound) {
				continue
			}
			if getErr != nil {
				return getErr
			}
			if asset.AssignmentID != image.assignmentID || asset.Purpose != "image" || asset.Status != "ready" || asset.Trashed {
				continue
			}
			var raw []byte
			if raw, err = t.readBlob(ctx, asset.ObjectPath, figureReadMax); err == nil {
				data, err = assetthumb.Fit(ctx, raw, figureEdge, figureQuality)
			}
			mime = "image/jpeg"
		case "drawing":
			data, err = t.readBlob(ctx, image.key, fieldlimits.DrawingImageBytes)
			mime = image.mime
		}
		if err != nil {
			obs.Log(ctx).Warn("mcp attempt image unreadable", "kind", image.shown.Kind, "question", image.shown.QuestionID,
				"error", obs.ScrubText(err.Error()))
			out.Unreadable = append(out.Unreadable, image.shown)
			continue
		}
		if image.drawing != nil {
			image.drawing.Image = true
		}
		c.content = append(c.content, &mcp.ImageContent{Data: data, MIMEType: mime})
		out.Images = append(out.Images, image.shown)
	}
	return nil
}

// readBlob reads a stored object of at most max bytes.
func (t *tools) readBlob(ctx context.Context, path string, max int64) ([]byte, error) {
	r, err := t.blob.Open(ctx, path)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, max+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > max {
		return nil, errors.New("mcpserver: a stored image is over its cap")
	}
	return data, nil
}

// paperPages are pages of an attempt answered on paper (renderPaper). The
// attempt route admitted the read; its paper files are the attempt's.
func (t *tools) paperPages(ctx context.Context, c *call, attempt map[string]any, pages []int) (getAssignmentOut, error) {
	var out getAssignmentOut
	files, _ := attempt["paperFiles"].([]any)
	if paper, _ := attempt["paper"].(string); paper == "" || len(files) == 0 {
		return out, refusal("pages go with an attempt answered on paper")
	}
	refs := make([]map[string]any, 0, len(files))
	for _, raw := range files {
		f, _ := raw.(map[string]any)
		refs = append(refs, map[string]any{"fileId": f["id"], "name": f["name"]})
	}
	var err error
	if out.Pages, out.Images, err = t.renderPaper(ctx, c, refs, pages); err != nil {
		return out, err
	}
	delete(attempt, "questions")
	delete(attempt, "answers")
	out.Attempt = attempt
	// A text page too long for the result is cut, as D6 cuts a row too large
	// alone, longest first.
	for over := size(out) - resultBudget + 512; over > 0; over = size(out) - resultBudget + 512 {
		i := 0
		for j := range out.Pages {
			if len(out.Pages[j].Text) > len(out.Pages[i].Text) {
				i = j
			}
		}
		if len(out.Pages) == 0 || len(out.Pages[i].Text) <= cutFloor {
			break
		}
		page := &out.Pages[i]
		page.Text, page.TextCut = cut(page.Text, max(len(page.Text)-over-16, cutFloor)), true
	}
	return out, nil
}

// renderPaper renders pages of submitted files in the retrieval service as AI
// marking renders a paper (/paper/pages), numbered across the files in
// order: a PDF's page or an image as an image after the JSON, a text or
// Office file as its text. The caller's route admitted the read.
func (t *tools) renderPaper(ctx context.Context, c *call, files []map[string]any, pages []int) ([]paperPage, []shownImage, error) {
	if t.pipe == nil {
		return nil, nil, errors.New("mcpserver: no retrieval service for a paper's pages")
	}
	raw, err := t.pipe.PostRaw(ctx, "/paper/pages", map[string]any{"files": files, "pages": pages})
	if err != nil {
		return nil, nil, pipelineErr(err)
	}
	var answer struct {
		Pages []struct {
			paperPage
			Image string `json:"image"`
		} `json:"pages"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return nil, nil, err
	}
	var shown []paperPage
	var images []shownImage
	for _, page := range answer.Pages {
		shown = append(shown, page.paperPage)
		if page.Image == "" {
			continue
		}
		mime, data, ok := strings.Cut(strings.TrimPrefix(page.Image, "data:"), ";base64,")
		if !ok {
			return nil, nil, errors.New("mcpserver: a paper page is not a data URL")
		}
		decoded, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			return nil, nil, err
		}
		c.content = append(c.content, &mcp.ImageContent{Data: decoded, MIMEType: mime})
		images = append(images, shownImage{Kind: "page", Page: page.Page})
	}
	return shown, images, nil
}
