package materialdoc

import (
	"fmt"
	"strings"
)

// FigureRefPrefix marks a library figure an agent placed in a note,
// `![caption](figure:<figure id>)`: the markdown converter keeps the reference
// as the image's assetId until the server stores the rendered figure as the
// note's own editor asset and puts that asset in its place (ResolveFigureRefs).
const FigureRefPrefix = "figure:"

// AssetRefPrefix marks an image an MCP agent placed in a note by id,
// `![caption](asset:<asset id>)` (Epo 2026-12-02, "images only"): an editor
// asset already uploaded to that note (create_upload_link with its
// material_id). The converter keeps the reference as the image's assetId
// until the server checks the asset is the note's and points the image at it
// (ResolveAssetRefs).
const AssetRefPrefix = "asset:"

// FigureAsset is the editor asset a figure or asset image points at. Audio
// marks an audio clip, which an asset reference places as an audio block.
type FigureAsset struct {
	ID          string
	Name        string
	ContentType string
	SizeBytes   int64
	Audio       bool
}

// FigureRefs lists the figure ids a converted document's images name, once
// each, in document order.
func FigureRefs(raw string) ([]string, error) { return imageRefs(raw, FigureRefPrefix) }

// AssetRefs lists the asset ids a converted document's images name by
// reference, once each, in document order.
func AssetRefs(raw string) ([]string, error) { return imageRefs(raw, AssetRefPrefix) }

func imageRefs(raw, prefix string) ([]string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	var refs []string
	seen := map[string]bool{}
	walkRefImages(doc.Value, prefix, func(node map[string]any, ref string) {
		if !seen[ref] {
			seen[ref] = true
			refs = append(refs, ref)
		}
	})
	return refs, nil
}

// ResolveFigureRefs points every figure image at its stored asset, with the
// fields an uploaded image node carries. A figure with no asset is ErrInvalid.
func ResolveFigureRefs(raw string, assets map[string]FigureAsset) (string, error) {
	return resolveImageRefs(raw, FigureRefPrefix, assets, "figure %s has no stored image")
}

// ResolveAssetRefs does the same for asset references, assets holding the
// note's own images and audio clips among the ids named: an audio clip's
// becomes an audio block, as the editor makes one (mediaNodeFromAsset), with
// no width. One not among them is ErrInvalid.
func ResolveAssetRefs(raw string, assets map[string]FigureAsset) (string, error) {
	return resolveImageRefs(raw, AssetRefPrefix, assets, "asset %s is not an image of this note")
}

func resolveImageRefs(raw, prefix string, assets map[string]FigureAsset, missingFormat string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	var missing string
	walkRefImages(doc.Value, prefix, func(node map[string]any, ref string) {
		asset, ok := assets[ref]
		if !ok {
			missing = ref
			return
		}
		node["assetId"] = asset.ID
		node["name"] = asset.Name
		node["contentType"] = asset.ContentType
		node["sizeBytes"] = asset.SizeBytes
		if asset.Audio {
			node["type"] = "audio"
			delete(node, "width")
		}
	})
	if missing != "" {
		return "", fmt.Errorf("%w: "+missingFormat, ErrInvalid, missing)
	}
	return Marshal(doc)
}

// LinkAssetRefs turns asset images back into what the converter made of them
// before asset references existed: a paragraph holding a link with no URL,
// its text the caption or else the reference. The chat's writes keep that
// shape (D17).
func LinkAssetRefs(raw string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	walkRefImages(doc.Value, AssetRefPrefix, func(node map[string]any, ref string) {
		label := ""
		caption, _ := node["caption"].([]any)
		for _, leaf := range caption {
			if text, ok := leaf.(map[string]any)["text"].(string); ok {
				label += text
			}
		}
		if label == "" {
			label = AssetRefPrefix + ref
		}
		id := node["id"]
		clear(node)
		node["type"], node["id"] = "p", id
		node["children"] = []any{map[string]any{"type": "a", "url": "", "id": newID("block"),
			"children": []any{map[string]any{"text": label}}}}
	})
	return Marshal(doc)
}

func walkRefImages(nodes []map[string]any, prefix string, visit func(node map[string]any, ref string)) {
	for _, node := range nodes {
		if assetID, _ := node["assetId"].(string); node["type"] == "img" && strings.HasPrefix(assetID, prefix) {
			visit(node, strings.TrimPrefix(assetID, prefix))
			continue
		}
		walkRefImages(children(node), prefix, visit)
	}
}
