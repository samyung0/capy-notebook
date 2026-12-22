package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"golang.org/x/image/webp"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Browser captures (openwiki/thumbnails.md, phase 2a;
// human/authorization-permissions-lifecycles.md 2026-10-11): an edited Office
// file, or a card an editor's open finds missing or old (Epo 2026-12-08).
// WebP only, small, editors only, written to B2 here with no upload session,
// charged to the file's payer.
const (
	thumbnailMaxBytes  = 128 << 10
	thumbnailMaxWidth  = 480
	thumbnailMaxHeight = 960
	// As the ingest render stores its thumbnails: a key names its bytes.
	thumbnailCacheControl = blob.PreviewCacheControl
)

type captureThumbnailInput struct {
	ID      string `path:"id"`
	RawBody []byte `contentType:"image/webp"`
}

func (a *api) registerThumbnails(api huma.API) {
	regWithMaxBody(api, http.MethodPost, "/api/files/{id}/thumbnail", "captureFileThumbnail", "Content",
		"Store a browser capture of a file's page 1 or first frame as its thumbnail", http.StatusNoContent,
		thumbnailMaxBytes, a.captureFileThumbnail)
	regWithMaxBody(api, http.MethodPost, "/api/canvases/{id}/thumbnail", "captureCanvasThumbnail", "materials",
		"Store a browser drawing of a canvas's board as its thumbnail", http.StatusNoContent,
		thumbnailMaxBytes, a.captureCanvasThumbnail)
}

// captureFileThumbnail stores an editor's capture of a file as its card,
// charged to the file's payer (fileCaptureAllowed).
func (a *api) captureFileThumbnail(ctx context.Context, in *captureThumbnailInput) (*Empty, error) {
	err := a.assertFileEditor(ctx, in.ID)
	if errors.Is(err, store.ErrNotFound) {
		// A bank question's film has its bank's editors.
		edits, berr := a.s.EditsBankFilm(ctx, userID(ctx), in.ID)
		if edits || berr != nil {
			err = berr
		}
	}
	if err != nil {
		return nil, hErr(err)
	}
	target, err := a.s.ThumbnailTarget(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if !takesThumbnailCapture(target) {
		return nil, huma.Error422UnprocessableEntity("only Office files, PDFs, images and films take captures")
	}
	if ok, err := a.fileCaptureAllowed(ctx, target); err != nil || !ok {
		return nil, captureRefusal(err)
	}
	return a.storeCapture(ctx, in, target.Key, a.s.ClaimThumbnailCapture, a.s.SetFileThumbnail)
}

// fileCaptureAllowed: as for a canvas (canEditMaterial), no card while the
// caller's or the payer's account is frozen, nor while the payer is at its
// storage limit. A submission charged to no one checks the caller only.
func (a *api) fileCaptureAllowed(ctx context.Context, target store.ThumbnailTarget) (bool, error) {
	payer := target.PayerID
	if payer == "" {
		payer = userID(ctx)
	}
	if readOnly, err := a.readOnly(ctx, payer); err != nil || readOnly {
		return false, err
	}
	if target.PayerID == "" {
		return true, nil
	}
	full, err := a.ownerFull(ctx, target.PayerID)
	return !full, err
}

// captureCanvasThumbnail stores a drawing of a canvas by a caller who may
// edit its board, charged to the canvas's payer (canEditMaterial: off while
// that payer is at its storage limit or either account is frozen).
func (a *api) captureCanvasThumbnail(ctx context.Context, in *captureThumbnailInput) (*Empty, error) {
	canvas, err := a.s.GetCanvas(ctx, userID(ctx), in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	if _, content, err := a.canEditMaterial(ctx, canvas.ID, canvas.Role); err != nil || !content {
		return nil, captureRefusal(err)
	}
	key, err := a.s.CanvasThumbnailKey(ctx, in.ID)
	if err != nil {
		return nil, hErr(err)
	}
	return a.storeCapture(ctx, in, key, a.s.ClaimCanvasThumbnailCapture, a.s.SetCanvasThumbnail)
}

func captureRefusal(err error) error {
	if err != nil {
		return hErr(err)
	}
	return huma.Error403Forbidden("this card cannot be captured now")
}

// storeCapture stores the capture at thumbs/{id}/{sha256}.webp and points the
// item at it. The same bytes as the current thumbnail (key) write nothing; a
// capture within store.ThumbnailCaptureInterval of the item's last one is
// refused. Nothing here retries: the browser drops a failed capture.
func (a *api) storeCapture(
	ctx context.Context,
	in *captureThumbnailInput,
	current string,
	claim func(context.Context, string) error,
	set func(context.Context, string, string, int) error,
) (*Empty, error) {
	if err := checkThumbnailWebP(in.RawBody); err != nil {
		return nil, huma.Error422UnprocessableEntity(err.Error())
	}
	sum := sha256.Sum256(in.RawBody)
	key := "thumbs/" + in.ID + "/" + hex.EncodeToString(sum[:]) + ".webp"
	if key == current {
		return &Empty{}, nil
	}
	// Before the claim: a capture that cannot be stored takes no interval.
	if a.blob == nil {
		return nil, huma.Error503ServiceUnavailable("thumbnail storage is not configured")
	}
	if err := claim(ctx, in.ID); errors.Is(err, store.ErrThumbnailTooSoon) {
		return nil, &huma.ErrorModel{
			Status: http.StatusTooManyRequests,
			Title:  http.StatusText(http.StatusTooManyRequests),
			Detail: err.Error(),
			Errors: []*huma.ErrorDetail{{Message: "thumbnail_too_soon"}},
		}
	} else if err != nil {
		return nil, hErr(err)
	}
	if _, err := a.blob.PutObjectOnce(ctx, key, bytes.NewReader(in.RawBody), "image/webp", thumbnailCacheControl); err != nil {
		obs.Log(ctx).Warn("thumbnail capture upload failed", "item_id", in.ID, "error", err)
		// A put that failed may still have written the object, also when the
		// browser left mid-put and cancelled the request.
		if err := a.s.EnqueueBlobDeletion(context.WithoutCancel(ctx), key); err != nil {
			obs.Log(ctx).Warn("thumbnail capture not queued for deletion", "item_id", in.ID, "key", key, "error", err)
		}
		// A browser that left is not a storage failure.
		if ctx.Err() != nil {
			return nil, hErr(ctx.Err())
		}
		return nil, huma.Error503ServiceUnavailable("thumbnail storage is unavailable")
	}
	if err := set(ctx, in.ID, key, len(in.RawBody)); err != nil {
		obs.Log(ctx).Warn("thumbnail capture not recorded", "item_id", in.ID, "key", key, "error", err)
		return nil, hErr(err)
	}
	return &Empty{}, nil
}

// takesThumbnailCapture: the files a browser draws: an Office file's page
// 1, a PDF's, an image, a film's first frame.
func takesThumbnailCapture(target store.ThumbnailTarget) bool {
	switch store.SourceEditFormat(target.Name, target.Kind) {
	case "docx", "xlsx", "pptx":
		return true
	}
	switch store.FileKind(target.Kind) {
	case store.FilePDF, store.FileImage, store.FileFilm:
		return true
	}
	return false
}

// checkThumbnailWebP accepts exactly one RIFF WebP image and nothing else:
// a lone "VP8 " or "VP8L" chunk, or "VP8X" with only its alpha flag, an
// optional "ALPH" and then the image chunk, which ends exactly where the RIFF
// size says the body ends. The image is at most thumbnailMaxWidth x
// thumbnailMaxHeight by its header, checked before the decode (x/image holds
// the frame to it), and must decode in full.
func checkThumbnailWebP(body []byte) error {
	if len(body) < 12 || string(body[:4]) != "RIFF" || string(body[8:12]) != "WEBP" {
		return errors.New("the thumbnail is not a WebP image")
	}
	if uint64(binary.LittleEndian.Uint32(body[4:8]))+8 != uint64(len(body)) {
		return errors.New("the thumbnail's RIFF size does not match its length")
	}
	if err := checkWebPChunks(body[12:]); err != nil {
		return err
	}
	config, err := webp.DecodeConfig(bytes.NewReader(body))
	if err != nil {
		return errors.New("the thumbnail is not a WebP image")
	}
	if config.Width < 1 || config.Width > thumbnailMaxWidth || config.Height < 1 || config.Height > thumbnailMaxHeight {
		return fmt.Errorf("the thumbnail is %dx%d, larger than %dx%d",
			config.Width, config.Height, thumbnailMaxWidth, thumbnailMaxHeight)
	}
	if _, err := webp.Decode(bytes.NewReader(body)); err != nil {
		return errors.New("the thumbnail does not decode")
	}
	return nil
}

// vp8xAlpha is the one VP8X flag a capture may set.
const vp8xAlpha = 0x10

// checkWebPChunks walks the chunks after "WEBP": each one's size (padded to
// even) must fit, and together they must be one of the layouts above with
// nothing before, between or after them.
func checkWebPChunks(data []byte) error {
	refuse := errors.New("the thumbnail holds more than one WebP image")
	var ids []string
	var vp8x []byte
	for len(data) > 0 {
		if len(data) < 8 || len(ids) == 3 {
			return refuse
		}
		size := uint64(binary.LittleEndian.Uint32(data[4:8]))
		end := 8 + size + size&1
		if end > uint64(len(data)) {
			return refuse
		}
		id := string(data[:4])
		if id == "VP8X" {
			vp8x = data[8 : 8+size]
		}
		ids = append(ids, id)
		data = data[end:]
	}
	image := func(id string) bool { return id == "VP8 " || id == "VP8L" }
	switch {
	case len(ids) == 1 && image(ids[0]):
		return nil
	case len(ids) >= 2 && ids[0] == "VP8X" && len(vp8x) == 10 && vp8x[0]&^vp8xAlpha == 0 &&
		image(ids[len(ids)-1]) && (len(ids) == 2 || ids[1] == "ALPH"):
		return nil
	}
	return refuse
}
