package imagecheck

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"path"
	"strings"
)

// A picture and its optional model travel as one bounded upload. Only the
// raster is written to the picture key. The same key owns the companion.
const ModelFooter = "CAPY3D01"
const MaxModel = 256 << 10

func ModelKey(key string) string {
	if strings.HasSuffix(strings.TrimSuffix(key, path.Ext(key)), ".model") {
		switch path.Ext(key) {
		case ".png", ".jpg", ".jpeg", ".webp":
			return key + ".json"
		}
	}
	return ""
}

type ModelRef struct {
	AssetID   string `json:"assetId,omitempty"`
	DrawingID string `json:"drawingId,omitempty"`
	SourceID  string `json:"sourceId,omitempty"`
}

var ErrModel = errors.New("invalid picture model")

// References replace the model in a resubmission or copy. Their padding
// keeps the same byte charge. Resolve against the caller before storing.
func SplitPicture(data []byte) (still, model []byte, ref ModelRef, err error) {
	if !bytes.HasSuffix(data, []byte(ModelFooter)) {
		return data, nil, ref, nil
	}
	end := len(data) - len(ModelFooter) - 4
	if end <= 0 {
		return nil, nil, ref, ErrModel
	}
	n := int(binary.BigEndian.Uint32(data[end:]))
	if n < 1 || n > MaxModel || n >= end {
		return nil, nil, ref, ErrModel
	}
	still, model = data[:end-n], data[end-n:end]
	var payload struct {
		ModelRef
		Data string     `json:"data"`
		Pose []*float64 `json:"pose"`
	}
	dec := json.NewDecoder(bytes.NewReader(model))
	dec.DisallowUnknownFields()
	if !json.Valid(model) || dec.Decode(&payload) != nil {
		return nil, nil, ref, ErrModel
	}
	ref = payload.ModelRef
	if ref != (ModelRef{}) {
		asset := ref.AssetID != "" && ref.DrawingID == "" && ref.SourceID == ""
		drawing := ref.AssetID == "" && ref.DrawingID != "" && ref.SourceID != ""
		if payload.Data != "" || payload.Pose != nil || (!asset && !drawing) {
			return nil, nil, ref, ErrModel
		}
		return still, model, ref, nil
	}
	if len(payload.Data) == 0 || len(payload.Data) > 128<<10 || strings.ContainsRune(payload.Data, 0) || len(payload.Pose) != 8 {
		return nil, nil, ref, ErrModel
	}
	for _, v := range payload.Pose {
		if v == nil {
			return nil, nil, ref, ErrModel
		}
	}
	atoms := 0
	for line := range strings.SplitSeq(payload.Data, "\n") {
		if strings.HasPrefix(line, "ATOM  ") || strings.HasPrefix(line, "HETATM") {
			atoms++
		}
	}
	if atoms > 2000 || (atoms == 0 && !(strings.HasPrefix(payload.Data, "\n  Capy            3D\n\n") && strings.HasSuffix(payload.Data, "M  END\n"))) {
		return nil, nil, ref, ErrModel
	}
	return still, model, ref, nil
}
