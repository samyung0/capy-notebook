package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/materialdoc"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// agentFigure is a generated chemical WebP or a library figure an agent placed in a note
// (`![caption](figure:<id>)`) or after a quiz question's text: the crop of the
// figure's box as a JPEG, which the library loader stored at publish and the
// retrieval service reads from the knowledge-base bucket.
// The note or quiz stores it as its own editor asset, like an image a user
// uploads.
type agentFigure struct {
	ID    string `json:"id"`
	Image []byte `json:"image"`
}

// agentFigures are one write's figures with the asset each becomes. The asset
// ids derive from the tool call, so a retried write finds the same assets.
type agentFigures struct {
	images map[string][]byte
	assets map[string]materialdoc.FigureAsset
	// The figures the converted markdown references, in order.
	used []string
}

func newAgentFigures(assistantMessageID, toolCallID string, figures []agentFigure) *agentFigures {
	f := &agentFigures{images: map[string][]byte{}, assets: map[string]materialdoc.FigureAsset{}}
	for _, figure := range figures {
		f.images[figure.ID] = figure.Image
		ext, contentType := ".jpg", "image/jpeg"
		if strings.HasPrefix(figure.ID, "chem_") {
			ext, contentType = ".webp", "image/webp"
		}
		f.assets[figure.ID] = materialdoc.FigureAsset{
			ID:          store.ChatAssetID(assistantMessageID, toolCallID+"/figure/"+figure.ID),
			Name:        fieldlimits.ClampFileName(figure.ID + ext),
			ContentType: contentType,
			SizeBytes:   int64(len(figure.Image)),
		}
	}
	return f
}

// hashFigures adds a write's figures to its request identity, each figure's
// id with the digest of its image; a write without figures keeps the identity
// it had before figures existed.
func hashFigures(payload map[string]any, figures []agentFigure) map[string]any {
	if len(figures) == 0 {
		return payload
	}
	digests := make(map[string]string, len(figures))
	for _, figure := range figures {
		sum := sha256.Sum256(figure.Image)
		digests[figure.ID] = hex.EncodeToString(sum[:])
	}
	payload["figures"] = digests
	return payload
}

// resolve points the converted markdown's figure images at their assets and
// records which figures it used. A figure the request did not render is
// refused naming it.
func (f *agentFigures) resolve(content string) (string, error) {
	refs, err := materialdoc.FigureRefs(content)
	if err != nil || len(refs) == 0 {
		return content, err
	}
	for _, ref := range refs {
		if _, ok := f.assets[ref]; !ok {
			return "", refusal(agenttools.ErrInvalidInput, "figure %s was not rendered for this write", ref)
		}
		if !slices.Contains(f.used, ref) {
			f.used = append(f.used, ref)
		}
	}
	return materialdoc.ResolveFigureRefs(content, f.assets)
}

// placeAssetImages points a converted note's `asset:<id>` images at the
// note's own uploaded images and audio clips for an MCP write (Epo
// 2026-12-02, "images only and leave html-embed out"; audio, Epo 2026-12-05, "Place it in notes"): each a ready image of materialID, one a save
// trashed restored ("" for a note not made yet, which has none), else the
// write is refused naming it; an html-embed block is refused, and so is a
// ```table-view fence the converter kept as code, saying why (Epo
// 2026-12-05). A chat write keeps what the converter made of such an image
// before (materialdoc.LinkAssetRefs, D17).
func (a *api) placeAssetImages(ctx context.Context, actor writeActor, materialID, content string) (string, error) {
	if actor.mcp {
		doc, err := materialdoc.Parse(content)
		if err != nil {
			return "", err
		}
		for _, node := range materialdoc.Nodes(doc.Value) {
			if node["type"] == materialdoc.HTMLEmbedType {
				return "", refusal(agenttools.ErrInvalidInput, "html-embed fences are not offered over MCP: write "+
					"the content as markdown")
			}
			if problem, kept := materialdoc.KeptTableViewFence(node); kept {
				return "", refusal(agenttools.ErrInvalidInput, "the ```table-view fence is not a table view: %s", problem)
			}
		}
	}
	refs, err := materialdoc.AssetRefs(content)
	if err != nil || len(refs) == 0 {
		return content, err
	}
	if !actor.mcp {
		return materialdoc.LinkAssetRefs(content)
	}
	if materialID == "" {
		return "", refusal(agenttools.ErrInvalidInput, "a new note has no images yet: create it, upload each image "+
			"with create_upload_link and the note's id as material_id, then place it with edit_document")
	}
	assets, err := a.s.PlaceMaterialMediaAssets(ctx, materialID, refs)
	if err != nil {
		return "", err
	}
	resolved := map[string]materialdoc.FigureAsset{}
	var missing []string
	for _, ref := range refs {
		asset, ok := assets[ref]
		if !ok {
			missing = append(missing, ref)
			continue
		}
		resolved[ref] = materialdoc.FigureAsset{ID: asset.ID, Name: asset.Name, ContentType: asset.ContentType,
			SizeBytes: asset.SizeBytes, Audio: asset.Purpose == "audio"}
	}
	if len(missing) > 0 {
		return "", refusal(agenttools.ErrInvalidInput, "%s: not an image or audio clip uploaded to this note (create_upload_link "+
			"with its material_id; the PUT answers the asset's id once it lands)", strings.Join(missing, ", "))
	}
	return materialdoc.ResolveAssetRefs(content, resolved)
}

// resolveQuizCommands points the figure images (assetId `figure:<id>`, from
// add_question_media) in a quiz edit's questions at their assets, the quiz's
// own like an uploaded quiz image, and records which figures they use. A
// figure the request did not render is refused naming it.
func (f *agentFigures) resolveQuizCommands(raw []json.RawMessage) ([]json.RawMessage, error) {
	out := make([]json.RawMessage, len(raw))
	for i, item := range raw {
		out[i] = item
		var command map[string]any
		if err := json.Unmarshal(item, &command); err != nil {
			return nil, refusal(agenttools.ErrInvalidInput, "invalid command: %v", err)
		}
		question, _ := command["question"].(map[string]any)
		if question == nil {
			continue
		}
		changed, err := f.resolveQuestion(question)
		if err != nil {
			return nil, err
		}
		if !changed {
			continue
		}
		encoded, err := json.Marshal(command)
		if err != nil {
			return nil, err
		}
		out[i] = encoded
	}
	return out, nil
}

// resolveQuestions does the same for a list of questions: the quiz a Make a
// quiz run saves, whose figures are crops of the paper's pages.
func (f *agentFigures) resolveQuestions(raw json.RawMessage) (json.RawMessage, error) {
	var list []map[string]any
	if err := json.Unmarshal(raw, &list); err != nil {
		return nil, err
	}
	changed := false
	for _, question := range list {
		c, err := f.resolveQuestion(question)
		if err != nil {
			return nil, err
		}
		changed = changed || c
	}
	if !changed {
		return raw, nil
	}
	return json.Marshal(list)
}

// resolveQuestion rewrites one question's figure images to their assets and
// reports whether it held any.
func (f *agentFigures) resolveQuestion(question map[string]any) (bool, error) {
	ids := questions.AssetIDs(question)
	idMap := make(map[string]string, len(ids))
	figures := false
	for _, id := range ids {
		ref, ok := strings.CutPrefix(id, materialdoc.FigureRefPrefix)
		if !ok {
			idMap[id] = id
			continue
		}
		asset, ok := f.assets[ref]
		if !ok {
			return false, refusal(agenttools.ErrInvalidInput, "figure %s was not rendered for this write", ref)
		}
		idMap[id], figures = asset.ID, true
		if !slices.Contains(f.used, ref) {
			f.used = append(f.used, ref)
		}
	}
	if figures {
		questions.RewriteAssetIDs(question, idMap)
	}
	return figures, nil
}

// put checks each used figure against the payer's image cap and writes its
// object. On error nothing is left behind; otherwise the caller deletes the
// returned objects of assets it did not insert (deleteAgentAssets).
func (a *api) putAgentFigures(ctx context.Context, f *agentFigures, imageMaxBytes int64) ([]store.AgentAsset, error) {
	if a.blob == nil {
		return nil, errors.New("blob store not configured")
	}
	assets := make([]store.AgentAsset, 0, len(f.used))
	for _, ref := range f.used {
		image, meta := f.images[ref], f.assets[ref]
		ext := ".jpg"
		if meta.ContentType == "image/webp" {
			ext = ".webp"
		}
		if !editorAssetSignatureAllowed("image", ext, image) {
			a.deleteAgentAssets(ctx, assets)
			return nil, refusal(agenttools.ErrInvalidInput, "figure %s is not a valid %s image", ref, meta.ContentType)
		}
		// The editors' pixel limit (Q348): captures stay under it.
		if err := imagecheck.CheckEditorImage(bytes.NewReader(image)); err != nil {
			a.deleteAgentAssets(ctx, assets)
			return nil, refusal(agenttools.ErrInvalidInput, "figure %s: %v", ref, err)
		}
		if meta.SizeBytes > imageMaxBytes {
			a.deleteAgentAssets(ctx, assets)
			return nil, refusal(agenttools.ErrQuotaRejected, "figure %s is %d bytes, over the plan's image cap of %d", ref, meta.SizeBytes, imageMaxBytes)
		}
		asset := store.AgentAsset{
			ID: meta.ID, Name: meta.Name, Purpose: "image", ObjectPath: store.EditorAssetObjectKey(meta.ID, ext),
			ContentType: meta.ContentType, SizeBytes: meta.SizeBytes,
		}
		if _, err := a.blob.PutObjectOnce(ctx, asset.ObjectPath, bytes.NewReader(image), asset.ContentType, ""); err != nil {
			a.deleteAgentAssets(ctx, assets)
			return nil, err
		}
		assets = append(assets, asset)
	}
	return assets, nil
}

// ensureFigureAssets stores an edit's figures as assets of the note or quiz it
// edits, under the chatting actor's image cap and quota (the actor pays, M16),
// and returns the ids of the assets it added (a retried edit adds none).
func (a *api) ensureFigureAssets(ctx context.Context, req internalDocumentsEditReq, f *agentFigures) ([]string, error) {
	_, _, limits, err := a.s.EditorAssetMaterial(ctx, req.Target.ID, req.UserID)
	if err != nil {
		return nil, err
	}
	assets, err := a.putAgentFigures(ctx, f, limits.ImageBytes)
	if err != nil {
		return nil, err
	}
	created, err := a.s.EnsureAgentAssets(ctx, req.UserID, req.Target.ID, assets)
	if err != nil {
		a.deleteAgentAssets(ctx, assets)
		return nil, err
	}
	unused := slices.DeleteFunc(slices.Clone(assets), func(asset store.AgentAsset) bool {
		return slices.Contains(created, asset.ID)
	})
	a.deleteAgentAssets(ctx, unused)
	a.thumbnailFigures(ctx, f, created)
	return created, nil
}

// thumbnailFigures starts the thumbnails of the figures stored as the assets
// ids (editor_asset_thumbnails.go).
func (a *api) thumbnailFigures(ctx context.Context, f *agentFigures, ids []string) {
	var images []editorImage
	for _, ref := range f.used {
		if id := f.assets[ref].ID; slices.Contains(ids, id) {
			data := f.images[ref]
			images = append(images, editorImage{id, func() ([]byte, error) { return data, nil }})
		}
	}
	a.thumbnailEditorImages(ctx, images)
}

// deleteAgentAssets removes the objects of assets whose rows were never
// inserted. Uncancelled: a pipeline timeout that failed the insert must not
// also cancel the delete, or the object stays with no row.
func (a *api) deleteAgentAssets(ctx context.Context, assets []store.AgentAsset) {
	for _, asset := range assets {
		_ = a.blob.Delete(context.WithoutCancel(ctx), asset.ObjectPath)
	}
}
