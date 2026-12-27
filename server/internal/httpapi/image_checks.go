package httpapi

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/blob"
	"github.com/samyung0/capy-notebook/server/internal/cmvfile"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// sourceBytesChecked is whether checkSourceBytes reads a source's bytes:
// an Office file, an image or a film.
func sourceBytesChecked(name, kind string) bool {
	return officeChecked(name) || kind == string(store.FileImage) || kind == string(store.FileFilm)
}

func officeChecked(name string) bool {
	switch strings.ToLower(filepath.Ext(name)) {
	case ".docx", ".pptx", ".xlsx":
		return true
	}
	return false
}

// checkSourceBytes runs the header checks on a source upload's bytes, read
// back from the bucket at its complete (Epo 2026-10-24, Q285, Q286): an
// Office file's pictures against the uploader's image cap and the long side,
// with no EMF or WMF, and an image file's area. The browser compresses to
// these first, so a refusal is final. A film's structure is checked too: the
// user's exporter wrote it, and the server runs nothing of it (Epo
// 2026-11-26).
func checkSourceBytes(name, kind string, imageMaxBytes int64, spool io.ReaderAt, size int64) error {
	if officeChecked(name) {
		return imageRefusal(imagecheck.CheckOffice(spool, size, imageMaxBytes))
	}
	switch kind {
	case string(store.FileImage):
		return imageRefusal(imagecheck.CheckSourceImage(io.NewSectionReader(spool, 0, size)))
	case string(store.FileFilm):
		return filmRefusal(cmvfile.Check(spool, size))
	}
	return nil
}

// pagePicturesHead opens every PDF the browser makes of page pictures
// (src/features/files/pagesPdf.ts).
const pagePicturesHead = "%PDF-1.4\n%Capy page pictures\n"

// checkPaperPDF refuses a PDF for a paper marking reads that is not its pages'
// pictures, which the browser draws before it uploads one: marking opens no
// other PDF
// (pipeline/retrieval/picture_pdf.py reads the rest of the file exactly).
func checkPaperPDF(ctx context.Context, objects blob.Store, path string) error {
	body, err := objects.Open(ctx, path)
	if err != nil {
		return err
	}
	defer body.Close()
	head := make([]byte, len(pagePicturesHead))
	if _, err := io.ReadFull(body, head); err != nil && !errors.Is(err, io.ErrUnexpectedEOF) && !errors.Is(err, io.EOF) {
		return err
	}
	if string(head) != pagePicturesHead {
		return huma.Error400BadRequest("a paper's PDF is uploaded as pictures of its pages: reload the page and add it again")
	}
	return nil
}

// drawnPageBytes is the largest JPEG of a page a browser drew.
const drawnPageBytes = 1 << 20

// drawnPageSize reads the pixel size of a page a browser drew and sent in
// base64, from its header. ok is a JPEG within drawnPageBytes and a source
// image's pixels: a flat page small in bytes can be huge once decoded.
func drawnPageSize(page string) (width, height int, ok bool) {
	data, err := base64.StdEncoding.DecodeString(page)
	if err != nil || len(data) > drawnPageBytes || imagecheck.CheckSourceImage(bytes.NewReader(data)) != nil {
		return 0, 0, false
	}
	format, width, height, err := imagecheck.Size(bytes.NewReader(data))
	return width, height, err == nil && format == "jpeg"
}

// filmRefusal answers a film that is not one as a 400 invalid_film, with the
// reason.
func filmRefusal(_ cmvfile.Meta, err error) error {
	var bad *cmvfile.Invalid
	if !errors.As(err, &bad) {
		return err
	}
	return &huma.ErrorModel{
		Status: http.StatusBadRequest,
		Title:  http.StatusText(http.StatusBadRequest),
		Detail: bad.Error(),
		Errors: []*huma.ErrorDetail{{Message: "invalid_film"}},
	}
}

// invalidFileName answers a name with a control, bidi or path separator
// character, or past the length (Q346).
func invalidFileName() error {
	return &huma.ErrorModel{
		Status: http.StatusUnprocessableEntity, Title: http.StatusText(http.StatusUnprocessableEntity),
		Detail: "file names may not hold control, bidi or path separator characters",
		Errors: []*huma.ErrorDetail{{Message: "invalid_name"}},
	}
}

// imageRefusal answers an image check's refusal as a 400 with its code.
func imageRefusal(err error) error {
	var refusal *imagecheck.Refusal
	if !errors.As(err, &refusal) {
		return err
	}
	return &huma.ErrorModel{
		Status: http.StatusBadRequest,
		Title:  http.StatusText(http.StatusBadRequest),
		Detail: refusal.Detail,
		Errors: []*huma.ErrorDetail{{Message: refusal.Code}},
	}
}
