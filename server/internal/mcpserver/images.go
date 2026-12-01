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
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// An attempt's images (todo-mcp.md §5 row 23 and its Build notes): the
// question's figures as AI marking sends them, a drawn answer's marking image
// while Capy keeps it, and a paper's pages rendered as /paper renders them.
// The attempt route admitted the read first; these are its own objects only:
// a figure must be its assignment's stored image, a drawing its attempt's.

// Blob opens a stored object: the app's bucket, for an attempt's images.
type Blob interface {
	Open(ctx context.Context, path string) (io.ReadCloser, error)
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
	// attemptID a drawing's attempt, whose drawing it must be.
	assignmentID string
	attemptID    string
	drawing      *drawnAnswer
}

// showImages reads q's images and puts them after the JSON, each named in
// out.Images. A figure that is not its assignment's ready image, or that
// cannot be read, is left out, as is a drawing whose marking image is gone
// (marked already, or saved under manual marking): no server render of a
// drawing exists, so its part says image false.
func (t *tools) showImages(ctx context.Context, c *call, out *getAssignmentOut, q *attemptQuestion) error {
	var drawings map[string]store.Drawing
	for _, image := range q.images {
		var data []byte
		var mime string
		switch image.shown.Kind {
		case "figure":
			asset, err := t.store.GetEditorAsset(ctx, image.shown.AssetID)
			if errors.Is(err, store.ErrNotFound) {
				continue
			}
			if err != nil {
				return err
			}
			if asset.AssignmentID != image.assignmentID || asset.Purpose != "image" || asset.Status != "ready" || asset.Trashed {
				continue
			}
			raw, err := t.readBlob(ctx, asset.ObjectPath, figureReadMax)
			if err != nil {
				return err
			}
			if data, err = assetthumb.Fit(raw, figureEdge, figureQuality); err != nil {
				continue
			}
			mime = "image/jpeg"
		case "drawing":
			if drawings == nil {
				var err error
				if drawings, err = t.store.AttemptDrawings(ctx, image.attemptID); err != nil {
					return err
				}
			}
			d := drawings[image.shown.PartID]
			if d.ImageKey == "" {
				continue
			}
			var err error
			if data, err = t.readBlob(ctx, d.ImageKey, fieldlimits.DrawingImageBytes); err != nil {
				return err
			}
			mime = d.ImageType
			image.drawing.Image = true
		}
		c.content = append(c.content, &mcp.ImageContent{Data: data, MIMEType: mime})
		out.Images = append(out.Images, image.shown)
	}
	return nil
}

// readBlob reads a stored object of at most max bytes.
func (t *tools) readBlob(ctx context.Context, path string, max int64) ([]byte, error) {
	if t.blob == nil {
		return nil, errors.New("mcpserver: no blob store for an attempt's images")
	}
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

// paperPages are pages of an attempt answered on paper, rendered in the
// retrieval service as AI marking renders them (/paper/pages): a PDF's page
// or an image as an image after the JSON, a text or Office file as its text.
// The attempt route admitted the read; its paper files are the attempt's.
func (t *tools) paperPages(ctx context.Context, c *call, attempt map[string]any, pages []int) (getAssignmentOut, error) {
	var out getAssignmentOut
	files, _ := attempt["paperFiles"].([]any)
	if paper, _ := attempt["paper"].(string); paper == "" || len(files) == 0 {
		return out, refusal("pages go with an attempt answered on paper")
	}
	if t.pipe == nil {
		return out, errors.New("mcpserver: no retrieval service for a paper's pages")
	}
	refs := make([]map[string]any, 0, len(files))
	for _, raw := range files {
		f, _ := raw.(map[string]any)
		refs = append(refs, map[string]any{"fileId": f["id"], "name": f["name"]})
	}
	raw, err := t.pipe.PostRaw(ctx, "/paper/pages", map[string]any{"files": refs, "pages": pages})
	if err != nil {
		return out, pipelineErr(err)
	}
	var answer struct {
		Pages []struct {
			paperPage
			Image string `json:"image"`
		} `json:"pages"`
	}
	if err := json.Unmarshal(raw, &answer); err != nil {
		return out, err
	}
	for _, page := range answer.Pages {
		out.Pages = append(out.Pages, page.paperPage)
		if page.Image == "" {
			continue
		}
		mime, data, ok := strings.Cut(strings.TrimPrefix(page.Image, "data:"), ";base64,")
		if !ok {
			return out, errors.New("mcpserver: a paper page is not a data URL")
		}
		decoded, err := base64.StdEncoding.DecodeString(data)
		if err != nil {
			return out, err
		}
		c.content = append(c.content, &mcp.ImageContent{Data: decoded, MIMEType: mime})
		out.Images = append(out.Images, shownImage{Kind: "page", Page: page.Page})
	}
	delete(attempt, "questions")
	delete(attempt, "answers")
	out.Attempt = attempt
	return out, nil
}
