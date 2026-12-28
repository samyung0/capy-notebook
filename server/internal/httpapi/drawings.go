package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// A drawing answer's board, and its marking image, sent with Done (assignments)
// or with Check (practice). The board is board JSON (internal/boardjson), kept
// in the drawing's row (Epo 2026-12-12); only a browser opening it checks its
// contents (boardLoad.ts).

// picturesMaxBody is one board's pictures at their most, as base64.
const picturesMaxBody = fieldlimits.BoardPicturesBytes * 4 / 3

// drawingMaxBody bounds a request carrying one board as JSON, its marking
// image and its pictures as base64.
const drawingMaxBody = fieldlimits.DrawingBoardBytes + fieldlimits.DrawingImageBytes*4/3 + picturesMaxBody + 8<<10

// drawingBodyDeadline gives a board with its pictures time to arrive on a slow
// uplink: huma's default 5 s fits the 750 KB a board was before pictures.
func drawingBodyDeadline(op *huma.Operation) {
	op.BodyReadTimeout = 60 * time.Second
}

// drawingWrites are the objects (images and pictures) a request has put in
// the bucket so far. One
// that then fails takes them out again: no row names them, nobody is charged
// for them, and the bucket sweep only reports.
type drawingWrites struct{ keys []string }

func (a *api) dropDrawingWrites(ctx context.Context, w *drawingWrites) {
	if len(w.keys) == 0 {
		return
	}
	// The request may be the thing that failed (a client gone): not its context.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
	defer cancel()
	if _, err := a.blob.DeleteObjects(ctx, w.keys); err != nil {
		obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceQuiz, "stage": "drawing_cleanup"})
	}
}

// drawingCache keeps a student's drawing out of shared caches.
const drawingCache = "private, max-age=3600"

var drawingImageTypes = map[string]string{
	"webp": "image/webp",
	"jpeg": "image/jpeg",
	"png":  "image/png",
}

// drawingPictureTypes are what the browser's compressor hands over: the
// marking image's types, and an animated GIF kept as it is (Epo 2026-11-09).
var drawingPictureTypes = map[string]string{
	"webp": "image/webp",
	"jpeg": "image/jpeg",
	"png":  "image/png",
	"gif":  "image/gif",
}

// drawingPicture is one picture on the board, by the id its image block names.
type drawingPicture struct {
	SourceID string `json:"sourceId" minLength:"1" maxLength:"128" pattern:"^[A-Za-z0-9_=-]+$"`
	Data     []byte `json:"data" doc:"The picture as the browser compressed it (WebP, JPEG, PNG or GIF), base64" maxLength:"1400000"`
}

type drawingUpload struct {
	Board json.RawMessage `json:"board" doc:"The board as board JSON (boardJson.ts), at most 525 KiB compact"`
	Image []byte          `json:"image,omitempty" doc:"The drawing's picture, the marking image (WebP, or JPEG or PNG where the browser makes no WebP), base64; required for an assignment, which keeps it with the attempt" maxLength:"420000"`
	// Pictures are every picture on the board, each time: the ones stored
	// before are replaced.
	Pictures []drawingPicture `json:"pictures,omitempty" maxItems:"16" doc:"The pictures pasted on the board"`
}

// The attempt's id names the bucket folder its objects go under, so it is
// bounded and patterned; a part id is bounded as questions bound it.
type assignmentDrawingInput struct {
	ID     string `path:"id" maxLength:"64" pattern:"^[A-Za-z0-9_-]+$"`
	PartID string `path:"partId" minLength:"1" maxLength:"128" pattern:"^[^/]+$"`
	Body   drawingUpload
}

type drawingSavedOutput struct {
	Body struct {
		ID string `json:"id" doc:"The stored drawing; the part's answer is {drawing: id}"`
	}
}

func (a *api) registerDrawings(api huma.API) {
	regWithMaxBody(api, "PUT", "/api/assignment-attempts/{id}/drawings/{partId}", "saveAssignmentDrawing", "assignments",
		"Store a drawing part's board (its marking image and its pictures) for a running attempt", 200, drawingMaxBody, a.saveAssignmentDrawing, drawingBodyDeadline)
	reg(api, "DELETE", "/api/assignment-attempts/{id}/drawings/{partId}", "deleteAssignmentDrawing", "assignments",
		"Forget a drawing part's stored drawing in a running attempt (Done on an emptied board)", 204, a.deleteAssignmentDrawing)
	reg(api, "GET", "/api/drawings/{id}", "getDrawing", "assignments",
		"A drawing answer's picture and the pictures on its board, as links that last the hour", 200, a.getDrawing)
	reg(api, "GET", "/api/drawings/{id}/board", "getDrawingBoard", "assignments",
		"A drawing answer's board, as board JSON", 200, a.getDrawingBoard)
	reg(api, "GET", "/api/drawings", "listDrawings", "assignments",
		"The caller's marked drawings, newest first (Files › Canvas)", 200, a.listDrawings)
	reg(api, "DELETE", "/api/drawings/{id}", "deleteDrawing", "assignments",
		"Delete one of the caller's marked drawings; its marks stay", 200, a.deleteDrawing)
	reg(api, "DELETE", "/api/drawings", "deleteAllDrawings", "assignments",
		"Delete every marked drawing the caller pays for; their marks stay", 200, a.deleteAllDrawings)
}

type assignmentDrawingPartInput struct {
	ID     string `path:"id" maxLength:"64" pattern:"^[A-Za-z0-9_-]+$"`
	PartID string `path:"partId" minLength:"1" maxLength:"128" pattern:"^[^/]+$"`
}

func (a *api) deleteAssignmentDrawing(ctx context.Context, in *assignmentDrawingPartInput) (*Empty, error) {
	return &Empty{}, assignmentError(a.s.DeleteAssignmentDrawing(ctx, userID(ctx), in.ID, in.PartID, time.Now()))
}

type drawingListInput struct {
	Workspaces string `query:"workspaces" doc:"Comma-separated workspace ids of the drawings' quizzes"`
	Location   string `query:"location" doc:"Comma-separated locations: workspace, standalone"`
	Limit      int    `query:"limit" minimum:"1" maximum:"100" default:"50"`
	Cursor     string `query:"cursor" doc:"Opaque cursor from the previous page"`
}

type drawingListOutput struct {
	Body store.MarkedDrawings
}

func (a *api) listDrawings(ctx context.Context, in *drawingListInput) (*drawingListOutput, error) {
	filter, err := listFilter("", in.Workspaces, in.Location)
	if err != nil {
		return nil, err
	}
	page, err := a.s.ListMarkedDrawings(ctx, userID(ctx), filter, in.Cursor, in.Limit)
	if err != nil {
		return nil, hErr(err)
	}
	// Every row is a drawing the caller pays for, so its picture is theirs to
	// read; the card shows it (Epo 2026-12-10).
	for i := range page.Items {
		if page.Items[i].ImageURL, err = a.thumbnailURL(ctx, page.Items[i].ImageKey); err != nil {
			return nil, hErr(err)
		}
	}
	return &drawingListOutput{Body: page}, nil
}

type drawingsDeletedOutput struct {
	Body struct {
		Deleted int `json:"deleted"`
	}
}

// deleteDrawing deletes a marked drawing its payer names; one still waiting on
// marking, or anyone else's, is not found.
func (a *api) deleteDrawing(ctx context.Context, in *drawingIDInput) (*drawingsDeletedOutput, error) {
	n, err := a.s.DeleteMarkedDrawings(ctx, userID(ctx), []string{in.ID})
	if err != nil {
		return nil, hErr(err)
	}
	if n == 0 {
		return nil, hErr(store.ErrNotFound)
	}
	out := &drawingsDeletedOutput{}
	out.Body.Deleted = n
	return out, nil
}

func (a *api) deleteAllDrawings(ctx context.Context, _ *struct{}) (*drawingsDeletedOutput, error) {
	n, err := a.s.DeleteMarkedDrawings(ctx, userID(ctx), nil)
	if err != nil {
		return nil, hErr(err)
	}
	out := &drawingsDeletedOutput{}
	out.Body.Deleted = n
	return out, nil
}

type drawingIDInput struct {
	ID string `path:"id" maxLength:"64"`
}

type drawingOutput struct {
	Body struct {
		ID       string               `json:"id"`
		PartID   string               `json:"partId"`
		ImageURL *string              `json:"imageUrl,omitempty" doc:"The drawing's picture, the marking image its Done made, which every thumbnail of it shows; a link that is the same all hour and lasts two, absent for a drawing kept without one"`
		Bytes    int64                `json:"bytes" doc:"The board's stored size, as charged"`
		Pictures []drawingPictureLink `json:"pictures" nullable:"false" doc:"The pictures on the board, each by the id its image block names, as links that last as the picture's does: its own, and its question's canvas's it points to"`
	}
}

type drawingPictureLink struct {
	ModelURL  string `json:"modelUrl,omitempty"`
	SizeBytes int64  `json:"sizeBytes,omitempty"`
	SourceID  string `json:"sourceId"`
	URL       string `json:"url"`
}

func (a *api) getDrawing(ctx context.Context, in *drawingIDInput) (*drawingOutput, error) {
	d, err := a.s.ReadableDrawing(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if a.blob == nil {
		return nil, hErr(errors.New("blob store not configured"))
	}
	out := &drawingOutput{}
	out.Body.ID, out.Body.PartID, out.Body.Bytes = d.ID, d.PartID, d.BoardBytes
	if out.Body.ImageURL, err = a.thumbnailURL(ctx, d.ImageKey); err != nil {
		return nil, hErr(err)
	}
	out.Body.Pictures = []drawingPictureLink{}
	var pictures []store.DrawingPicture
	if d.PictureBytes > 0 {
		if pictures, err = a.s.DrawingPictures(ctx, d.ID); err != nil {
			return nil, hErr(err)
		}
	}
	// The question's pictures its board points to (Epo 2026-12-10), behind
	// the drawing's own under the same id.
	question, err := a.s.DrawingQuestionPictures(ctx, d)
	if err != nil {
		return nil, hErr(err)
	}
	own := map[string]bool{}
	for _, picture := range pictures {
		own[picture.SourceID] = true
	}
	for _, picture := range question {
		if !own[picture.SourceID] {
			pictures = append(pictures, picture)
		}
	}
	for _, picture := range pictures {
		link, err := a.blob.PresignStableGet(ctx, picture.Object.Key)
		if err != nil {
			return nil, hErr(err)
		}
		item := drawingPictureLink{SourceID: picture.SourceID, URL: link}
		if key := imagecheck.ModelKey(picture.Object.Key); key != "" {
			item.ModelURL, err = a.blob.PresignStableGet(ctx, key)
			if err != nil {
				return nil, hErr(err)
			}
			item.SizeBytes = picture.Object.Bytes
		}
		out.Body.Pictures = append(out.Body.Pictures, item)
	}
	return out, nil
}

// getDrawingBoard answers a drawing's board to a reader getDrawing admits.
// Done again replaces the board under the same id, so it is not cached.
func (a *api) getDrawingBoard(ctx context.Context, in *drawingIDInput) (*boardOutput, error) {
	d, err := a.s.ReadableDrawing(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	board, err := a.s.DrawingBoard(ctx, d.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return &boardOutput{Body: board}, nil
}

// boardOutput answers a board as board JSON.
type boardOutput struct {
	Body json.RawMessage `doc:"The board as board JSON (boardJson.ts)"`
}

// checkedBoard checks a board sent as board JSON: its outline, depth and the
// cap on its compact bytes (boardjson.Check), tooBig said past the cap and
// tooMany past the picture count.
func checkedBoard(raw json.RawMessage, tooBig, tooMany string) (boardjson.Board, error) {
	board, err := boardjson.Check(raw)
	switch {
	case errors.Is(err, boardjson.ErrTooBig):
		return board, huma.Error422UnprocessableEntity(tooBig)
	case errors.Is(err, boardjson.ErrPictures):
		return board, huma.Error422UnprocessableEntity(tooMany)
	case errors.Is(err, boardjson.ErrNotBoard):
		return board, huma.Error400BadRequest("this board can't be read")
	}
	return board, err
}

// checkedUpload is a drawing upload as checked: its board as it is kept.
type checkedUpload struct {
	drawingUpload
	board boardjson.Board
}

// checkedDrawing checks a board and an image a browser sent, before anything
// reaches the bucket.
func checkedDrawing(in drawingUpload) (checkedUpload, string, error) {
	board, err := checkedBoard(in.Board, "this drawing is too big to save", store.TooManyDrawingPictures)
	if err != nil {
		return checkedUpload{}, "", err
	}
	out := checkedUpload{drawingUpload: in, board: board}
	if len(in.Image) == 0 {
		return out, "", nil
	}
	if len(in.Image) > fieldlimits.DrawingImageBytes {
		return out, "", huma.Error422UnprocessableEntity("this drawing's image is too big")
	}
	format, width, height, err := imagecheck.DecodableSize(bytes.NewReader(in.Image))
	contentType, allowed := drawingImageTypes[format]
	if err != nil || !allowed {
		return out, "", huma.Error400BadRequest("the drawing's image is not a WebP, JPEG or PNG")
	}
	if width > fieldlimits.DrawingImageSide || height > fieldlimits.DrawingImageSide {
		return out, "", huma.Error422UnprocessableEntity("this drawing's image is too big")
	}
	return out, contentType, nil
}

// checkedPictures checks the pictures a board came with, before anything
// reaches the bucket, and answers each one's content type: at most
// BoardPictures, each a WebP, JPEG, PNG or GIF of at most BoardPictureBytes,
// under an id no other has.
func checkedPictures(in []drawingPicture) ([]string, error) {
	if len(in) > fieldlimits.BoardPictures {
		return nil, huma.Error422UnprocessableEntity(store.TooManyDrawingPictures)
	}
	if pictureBytes(in) > fieldlimits.BoardPicturesBytes {
		return nil, huma.Error422UnprocessableEntity(boardcatalog.PicturesTooLarge())
	}
	types := make([]string, len(in))
	seen := map[string]bool{}
	for i, picture := range in {
		if !questions.PictureID.MatchString(picture.SourceID) || seen[picture.SourceID] {
			return nil, huma.Error400BadRequest("a picture's id is missing, malformed or repeated")
		}
		seen[picture.SourceID] = true
		if len(picture.Data) > fieldlimits.BoardPictureBytes {
			return nil, huma.Error422UnprocessableEntity("a picture on this drawing is too big")
		}
		still, model, _, err := imagecheck.SplitPicture(picture.Data)
		if err != nil {
			return nil, huma.Error400BadRequest(err.Error())
		}
		format, width, height, err := imagecheck.DecodableSize(bytes.NewReader(still))
		if model != nil && format == "gif" {
			return nil, huma.Error400BadRequest("invalid model still")
		}
		contentType, allowed := drawingPictureTypes[format]
		if err != nil || !allowed {
			return nil, huma.Error400BadRequest("a picture on this drawing is not a WebP, JPEG, PNG or GIF")
		}
		// The side the browser's compressor keeps every picture within, a GIF
		// included: a header claiming more would be decoded by whoever opens it.
		if width > imagecheck.MaxSide || height > imagecheck.MaxSide {
			return nil, huma.Error422UnprocessableEntity("a picture on this drawing is too big")
		}
		types[i] = contentType
	}
	return types, nil
}

// The answer points at the question's files and uploads only its own.
func drawingSizes(in []drawingPicture) map[string]int64 {
	sizes := make(map[string]int64, len(in))
	for _, pic := range in {
		sizes[pic.SourceID] = int64(len(pic.Data))
	}
	return sizes
}

// pictureBytes is what a board's pictures hold together.
func pictureBytes(in []drawingPicture) int64 {
	var size int64
	for _, picture := range in {
		size += int64(len(picture.Data))
	}
	return size
}

// putDrawingPictures writes a board's checked pictures to the bucket under
// folder.
func (a *api) putDrawingPictures(ctx context.Context, w *drawingWrites, folder string, pictures []drawingPicture, types []string) ([]store.DrawingPicture, error) {
	out := make([]store.DrawingPicture, 0, len(pictures))
	for i, picture := range pictures {
		still, model, err := a.splitModelPicture(ctx, userID(ctx), picture.Data)
		if err != nil {
			return nil, err
		}
		ext := drawingExtension(types[i])
		if model != nil {
			ext = ".model" + ext
		}
		object := store.DrawingObject{
			Key:   "drawings/" + folder + "/" + store.ObjectKeyID("img") + ext,
			Bytes: int64(len(picture.Data)),
			Type:  types[i],
		}
		if model != nil {
			key := object.Key + ".json"
			if _, err := a.blob.PutObjectOnce(ctx, key, bytes.NewReader(model), "application/json", drawingCache); err != nil {
				return nil, err
			}
			w.keys = append(w.keys, key)
		}
		if _, err := a.blob.PutObjectOnce(ctx, object.Key, bytes.NewReader(still), object.Type, drawingCache); err != nil {
			return nil, err
		}
		w.keys = append(w.keys, object.Key)
		out = append(out, store.DrawingPicture{SourceID: picture.SourceID, Object: object})
	}
	return out, nil
}

// putDrawingImage writes a checked marking image to the bucket under folder,
// once the caller is authorized; the drawing row that names it is written
// after. No image type writes none.
func (a *api) putDrawingImage(ctx context.Context, w *drawingWrites, folder string, img []byte, imageType string) (*store.DrawingObject, error) {
	if imageType == "" {
		return nil, nil
	}
	if a.blob == nil {
		return nil, errors.New("blob store not configured")
	}
	image := &store.DrawingObject{
		Key:   "drawings/" + folder + "/" + store.ObjectKeyID("image") + drawingExtension(imageType),
		Bytes: int64(len(img)),
		Type:  imageType,
	}
	if _, err := a.blob.PutObjectOnce(ctx, image.Key, bytes.NewReader(img), imageType, drawingCache); err != nil {
		return nil, err
	}
	w.keys = append(w.keys, image.Key)
	return image, nil
}

// keptImage is a drawing's marking image read back from the bucket.
type keptImage struct {
	data        []byte
	contentType string
}

// keptDrawingImages reads, by drawing, the kept marking images of the
// attempt's drawings being marked, each named by the part it is stored under
// (drawingParts, questions.DrawingParts): an assignment's, kept with the
// attempt (Epo 2026-12-02), or a practice part's left Not marked; every part a
// drawing answers is marked on the one image read. A drawing with no image is
// absent and its parts stay as they are, as are one's whose image can't be
// read: the rest still mark.
func (a *api) keptDrawingImages(ctx context.Context, attemptID string, drawingParts []string) (map[string]keptImage, error) {
	if len(drawingParts) == 0 {
		return nil, nil
	}
	drawings, err := a.s.AttemptDrawings(ctx, attemptID)
	if err != nil {
		return nil, err
	}
	out := map[string]keptImage{}
	for _, partID := range drawingParts {
		d := drawings[partID]
		if _, read := out[partID]; read || d.ImageKey == "" {
			continue
		}
		data, err := a.readKeptImage(ctx, d.ImageKey)
		if err != nil {
			obs.CaptureErr(ctx, err, map[string]string{"surface": store.SurfaceQuiz, "stage": "drawing_image"})
			continue
		}
		out[partID] = keptImage{data: data, contentType: d.ImageType}
	}
	return out, nil
}

func (a *api) readKeptImage(ctx context.Context, key string) ([]byte, error) {
	if a.blob == nil {
		return nil, errors.New("blob store not configured")
	}
	r, err := a.blob.Open(ctx, key)
	if err != nil {
		return nil, err
	}
	defer r.Close()
	data, err := io.ReadAll(io.LimitReader(r, fieldlimits.DrawingImageBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > fieldlimits.DrawingImageBytes {
		return nil, errors.New("a kept drawing image is over the image cap")
	}
	return data, nil
}

func drawingExtension(contentType string) string {
	switch contentType {
	case "image/jpeg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/gif":
		return ".gif"
	}
	return ".webp"
}

func (a *api) saveAssignmentDrawing(ctx context.Context, in *assignmentDrawingInput) (*drawingSavedOutput, error) {
	if err := a.requireAccountMutate(ctx); err != nil {
		return nil, err
	}
	// The browser sends the picture with every Done, kept with the attempt for
	// marking, regrades and a teacher's agent (Epo 2026-12-02).
	if len(in.Body.Image) == 0 {
		return nil, huma.Error422UnprocessableEntity("an assignment drawing is saved with its picture")
	}
	upload, imageType, err := checkedDrawing(in.Body)
	if err != nil {
		return nil, err
	}
	pictureTypes, err := checkedPictures(in.Body.Pictures)
	if err != nil {
		return nil, err
	}
	// Nothing reaches the bucket before the attempt, the part and the account
	// pass (Q693). The picture is kept under any marking (Epo 2026-12-02).
	// One moment for both checks: a Done that arrived inside a time limit's
	// grace is not turned away because its bucket writes ran past it.
	now := time.Now()
	if err := a.s.CheckAssignmentDrawing(ctx, userID(ctx), in.ID, in.PartID, drawingSizes(in.Body.Pictures), now); err != nil {
		return nil, drawingSaveError(err)
	}
	writes := &drawingWrites{}
	image, err := a.putDrawingImage(ctx, writes, in.ID, in.Body.Image, imageType)
	if err != nil {
		a.dropDrawingWrites(ctx, writes)
		return nil, hErr(err)
	}
	pictures, err := a.putDrawingPictures(ctx, writes, in.ID, in.Body.Pictures, pictureTypes)
	if err != nil {
		a.dropDrawingWrites(ctx, writes)
		return nil, hErr(err)
	}
	saved, err := a.s.SaveAssignmentDrawing(ctx, userID(ctx), in.ID, in.PartID, upload.board, image, pictures, now)
	if err != nil {
		a.dropDrawingWrites(ctx, writes)
		return nil, drawingSaveError(err)
	}
	out := &drawingSavedOutput{}
	out.Body.ID = saved.ID
	return out, nil
}

func drawingSaveError(err error) error {
	if refused := (*store.DrawingPicturesError)(nil); errors.As(err, &refused) {
		return hErr(err)
	}
	if errors.Is(err, store.ErrNotDrawingPart) {
		return huma.Error422UnprocessableEntity("that part takes no drawing")
	}
	return assignmentError(err)
}

// checkDrawingsSize counts what keeping a practice check's drawings could
// take, boards as charged and images included, for the storage gate before
// marking (Q694).
func checkDrawingsSize(plan gradePlan) int64 {
	var size int64
	for partID, drawing := range plan.drawings {
		size += drawing.board.Bytes + pictureBytes(drawing.Pictures)
		if plan.open[partID].imageType != "" {
			size += int64(len(drawing.Image))
		}
	}
	return size
}

// keepCheckDrawings puts a practice check's marking images and pictures in
// the bucket, for the boards kept in their rows: the image is kept for good,
// as every thumbnail of the drawing shows it (Epo 2026-12-10), and Check again
// marks a part left Not marked on it (Epo 2026-11-06).
func (a *api) keepCheckDrawings(ctx context.Context, w *drawingWrites, plan gradePlan) (map[string]store.QuizDrawing, error) {
	if len(plan.drawings) == 0 {
		return nil, nil
	}
	out := make(map[string]store.QuizDrawing, len(plan.drawings))
	for partID, drawing := range plan.drawings {
		image, err := a.putDrawingImage(ctx, w, userID(ctx), drawing.Image, plan.open[partID].imageType)
		if err != nil {
			return nil, err
		}
		pictures, err := a.putDrawingPictures(ctx, w, userID(ctx), drawing.Pictures, plan.pictureTypes[partID])
		if err != nil {
			return nil, err
		}
		out[partID] = store.QuizDrawing{Board: drawing.board, Image: image, Pictures: pictures}
	}
	return out, nil
}
