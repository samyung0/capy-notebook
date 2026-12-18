package httpapi

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net/http"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/planlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// editorAssetRules lists, per purpose, each allowed extension's content types.
// A note's media are images and audio only (Epo 2026-10-15). No AVIF: Go
// decodes none and the AI grader takes PNG, JPEG or WebP, so the browser
// re-encodes it first (src/lib/fitImage.ts, Epo 2026-11-23).
var editorAssetRules = map[string]map[string][]string{
	"image": {
		".png": {"image/png"}, ".jpg": {"image/jpeg"}, ".jpeg": {"image/jpeg"},
		".gif": {"image/gif"}, ".webp": {"image/webp"},
	},
	"audio": {
		".mp3": {"audio/mpeg"}, ".wav": {"audio/wav", "audio/x-wav"},
		".ogg": {"audio/ogg"}, ".flac": {"audio/flac"}, ".m4a": {"audio/mp4", "audio/x-m4a"},
		".aac": {"audio/aac"},
	},
}

func init() {
	// An item's cover image (Epo 2026-12-05) takes what an editor image does,
	// compressed the same way in the browser (fitImage: WebP, JPEG on Safari).
	editorAssetRules["cover"] = editorAssetRules["image"]
}

// imagePurpose says whether an asset of the purpose is an image the complete
// reads back and checks (imagecheck).
func imagePurpose(purpose string) bool { return purpose == "image" || purpose == "cover" }

type reserveEditorAssetRequest struct {
	Model       bool   `json:"model3d,omitempty"`
	Name        string `json:"name"`
	Purpose     string `json:"purpose"`
	SizeBytes   int64  `json:"sizeBytes"`
	ContentType string `json:"contentType"`
}

func normalizeMediaType(value string) (string, error) {
	if strings.ContainsAny(value, "\r\n") {
		return "", errors.New("invalid content type")
	}
	mediaType, _, err := mime.ParseMediaType(value)
	if err != nil {
		return "", errors.New("invalid content type")
	}
	return strings.ToLower(mediaType), nil
}

func validateEditorAssetMetadata(
	in reserveEditorAssetRequest,
	storageCeiling int64,
	limits planlimits.Limits,
) (name, ext, contentType string, err error) {
	name = strings.TrimSpace(in.Name)
	name = fieldlimits.ClampFileName(path.Base(strings.ReplaceAll(name, `\`, "/")))
	hasControl := strings.IndexFunc(name, func(r rune) bool { return r < 0x20 || r == 0x7f }) >= 0
	if name == "" || name == "." || hasControl {
		return "", "", "", errors.New("file name is required")
	}
	rule, ok := editorAssetRules[in.Purpose]
	if !ok {
		return "", "", "", errors.New("purpose must be image, audio or cover")
	}
	// The uploader's plan cap (the browser shrinks larger images first), never
	// above the storage ceiling.
	maxBytes := min(limits.EditorAssetBytes(in.Purpose), storageCeiling)
	if in.SizeBytes <= 0 || in.SizeBytes > maxBytes {
		return "", "", "", fmt.Errorf("%s uploads must be between 1 byte and %d MB", in.Purpose, maxBytes>>20)
	}
	ext = strings.ToLower(filepath.Ext(name))
	allowedMimes, ok := rule[ext]
	if !ok {
		return "", "", "", fmt.Errorf("%s files with extension %q are not allowed", in.Purpose, ext)
	}
	contentType, err = normalizeMediaType(in.ContentType)
	if err != nil {
		return "", "", "", err
	}
	for _, allowed := range allowedMimes {
		if contentType == allowed {
			return name, ext, contentType, nil
		}
	}
	return "", "", "", fmt.Errorf("content type %q does not match %s extension %q", contentType, in.Purpose, ext)
}

// editorAssetScope is where a material's editor assets live: always the
// material, so its saves and purge delete them, and its workspace when it has
// one. A cover image's is its item: a workspace alone, a material or a bank.
type editorAssetScope struct {
	workspaceID, materialID, bankID string
	// cover: the cover-uploads routes, whose uploads are cover images and
	// nothing else.
	cover bool
	// The material's kind: a canvas takes no board asset.
	kind store.MaterialKind
	// The uploader's plan limits, which cap each asset (EditorAssetBytes).
	// Bank figures have their own limit (bank/assets.go).
	limits planlimits.Limits
}

// editorAssetScopeFor admits an editor of the route's material and resolves the
// scope: the material plus its workspace when it has one. The uploader pays
// (Epo 2026-10-24, M16). The store transaction rechecks both.
func (a *api) editorAssetScopeFor(w http.ResponseWriter, r *http.Request) (editorAssetScope, bool) {
	materialID := id(r)
	err := a.s.AssertMaterialEditor(r.Context(), uid(r), materialID)
	if errors.Is(err, store.ErrForbidden) {
		writeJSON(w, http.StatusForbidden, map[string]string{"message": "material editor access required"})
		return editorAssetScope{}, false
	}
	if err != nil {
		a.fail(w, err)
		return editorAssetScope{}, false
	}
	workspaceID, kind, limits, err := a.s.EditorAssetMaterial(r.Context(), materialID, uid(r))
	if err != nil {
		a.fail(w, err)
		return editorAssetScope{}, false
	}
	return editorAssetScope{workspaceID: workspaceID, materialID: materialID, kind: kind, limits: limits}, true
}

func (s editorAssetScope) store() store.AssetScope {
	return store.AssetScope{WorkspaceID: s.workspaceID, MaterialID: s.materialID, BankID: s.bankID, Cover: s.cover}
}

// owns says whether the upload belongs to the scope.
func (s editorAssetScope) owns(upload store.EditorAssetUpload) bool {
	return upload.WorkspaceID == s.workspaceID && upload.MaterialID == s.materialID && upload.ItemBankID == s.bankID
}

// assetScopeFunc admits the caller to a route's uploads and resolves their
// scope, answering the refusal itself.
type assetScopeFunc func(w http.ResponseWriter, r *http.Request) (editorAssetScope, bool)

// materialCoverScope admits an editor of the route's note, quiz or flashcard
// set to its cover image, as its details patch does.
func (a *api) materialCoverScope(w http.ResponseWriter, r *http.Request) (editorAssetScope, bool) {
	scope, ok := a.editorAssetScopeFor(w, r)
	if !ok {
		return scope, false
	}
	if !store.TakesCover(scope.kind) {
		answerError(w, r, huma.Error422UnprocessableEntity(store.ErrCoverKind.Error()))
		return scope, false
	}
	scope.cover = true
	return scope, true
}

// workspaceCoverScope admits the route's workspace's owner and editor members
// to its cover image, as its details patch does; the store rechecks.
func (a *api) workspaceCoverScope(w http.ResponseWriter, r *http.Request) (editorAssetScope, bool) {
	if err := a.s.AssertWorkspaceMemberEditor(r.Context(), uid(r), id(r)); err != nil {
		answerError(w, r, hErr(err))
		return editorAssetScope{}, false
	}
	limits, err := a.s.PayerPlanLimits(r.Context(), uid(r))
	if err != nil {
		answerError(w, r, err)
		return editorAssetScope{}, false
	}
	return editorAssetScope{workspaceID: id(r), cover: true, limits: limits}, true
}

// bankCoverScope admits the route's bank's owner to its cover image, as its
// details patch does; the store rechecks.
func (a *api) bankCoverScope(w http.ResponseWriter, r *http.Request) (editorAssetScope, bool) {
	bank, err := a.s.GetItemBank(r.Context(), uid(r), id(r))
	if err == nil && bank.Role != store.BankOwner {
		err = store.ErrForbidden
	}
	if err != nil {
		answerError(w, r, bankError(err))
		return editorAssetScope{}, false
	}
	limits, err := a.s.PayerPlanLimits(r.Context(), uid(r))
	if err != nil {
		answerError(w, r, err)
		return editorAssetScope{}, false
	}
	return editorAssetScope{bankID: bank.ID, cover: true, limits: limits}, true
}

// bankQuestionScope admits the route's bank's editors to its questions'
// images (Epo 2026-12-08), which they upload before the question's
// Save names them (store.adoptBankAssetsTx); the store rechecks. The uploader
// pays, as for a material's.
func (a *api) bankQuestionScope(w http.ResponseWriter, r *http.Request) (editorAssetScope, bool) {
	bank, err := a.s.GetItemBank(r.Context(), uid(r), id(r))
	if err == nil && bank.Role != store.BankOwner && bank.Role != store.BankEditor {
		err = store.ErrForbidden
	}
	if err != nil {
		answerError(w, r, bankError(err))
		return editorAssetScope{}, false
	}
	limits, err := a.s.PayerPlanLimits(r.Context(), uid(r))
	if err != nil {
		answerError(w, r, err)
		return editorAssetScope{}, false
	}
	return editorAssetScope{bankID: bank.ID, limits: limits}, true
}

// createAssetUpload opens one image or audio clip upload for a
// material, or a cover image for an item (Epo 2026-12-02; see uploads.go):
// it checks the metadata, reserves the uploader's storage (M16) and answers
// the presigned PUT to the upload's pending key. An upload past the upload
// rate class is told when to send (uploadWait). With ?check=1 it runs the
// checks alone and answers 204, as a source's create does.
func (a *api) createAssetUpload(scopeFor assetScopeFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		scope, ok := scopeFor(w, r)
		if !ok {
			return
		}
		if r.URL.Query().Get("check") == "1" {
			if err := a.checkEditorAssetUpload(w, r, scope); err != nil {
				answerError(w, r, err)
				return
			}
			w.WriteHeader(http.StatusNoContent)
			return
		}
		start, err := a.startEditorAssetUpload(w, r, scope)
		if err != nil {
			answerError(w, r, err)
			return
		}
		writeJSON(w, http.StatusCreated, start)
	}
}

func (a *api) startEditorAssetUpload(w http.ResponseWriter, r *http.Request, scope editorAssetScope) (uploadStart, error) {
	ctx := r.Context()
	if a.blob == nil {
		return uploadStart{}, errors.New("blob store not configured")
	}
	in, err := readAssetUploadRequest(w, r, scope)
	if err != nil {
		return uploadStart{}, err
	}
	name, ext, contentType, err := a.checkEditorAsset(in, scope)
	if err != nil {
		return uploadStart{}, err
	}
	// Refused before it waits for its class; the reservation gates again.
	if err := a.s.AssertEditorAssetRoom(ctx, scope.store(), uid(r), in.SizeBytes); err != nil {
		return uploadStart{}, err
	}
	if err := a.s.AssertOpenUploadRoom(ctx, uid(r)); err != nil {
		return uploadStart{}, err
	}
	if err := a.takeUploadClass(ctx, uid(r)); err != nil {
		return uploadStart{}, err
	}
	assetID := randID("asset")
	if in.Model {
		assetID = randID("asset_model")
		ext = ".model" + ext
	}
	uploadID := randID("eau")
	incoming := incomingObjectKey(uploadID, store.ObjectKeyID("blob")+ext)
	if _, _, err := a.s.CreateEditorAssetReservation(ctx, store.NewEditorAssetReservation{
		AssetID: assetID, UploadID: uploadID, WorkspaceID: scope.workspaceID, MaterialID: scope.materialID, BankID: scope.bankID, CreatedBy: uid(r),
		Name: name, Purpose: in.Purpose, ObjectPath: incoming, FinalPath: store.EditorAssetObjectKey(assetID, ext),
		ContentType: contentType, DeclaredSize: in.SizeBytes, ExpiresAt: time.Now().UTC().Add(uploadSessionTTL),
	}); err != nil {
		return uploadStart{}, err
	}
	start, err := a.openUploadLink(ctx, uploadID, incoming, contentType, in.SizeBytes)
	if err != nil {
		a.releaseEditorAssetUpload(ctx, uploadID)
		return uploadStart{}, err
	}
	return start, nil
}

// readAssetUploadRequest reads a create's metadata; a cover-uploads route's
// purpose may be left out.
func readAssetUploadRequest(w http.ResponseWriter, r *http.Request, scope editorAssetScope) (reserveEditorAssetRequest, error) {
	var in reserveEditorAssetRequest
	if err := readUploadRequest(w, r, &in); err != nil {
		return in, err
	}
	if scope.cover && in.Purpose == "" {
		in.Purpose = "cover"
	}
	return in, nil
}

// checkEditorAssetUpload runs a create's checks with nothing opened: the
// metadata and the uploader's room, not the open-upload cap.
func (a *api) checkEditorAssetUpload(w http.ResponseWriter, r *http.Request, scope editorAssetScope) error {
	in, err := readAssetUploadRequest(w, r, scope)
	if err != nil {
		return err
	}
	if _, _, _, err := a.checkEditorAsset(in, scope); err != nil {
		return err
	}
	return a.s.AssertEditorAssetRoom(r.Context(), scope.store(), uid(r), in.SizeBytes)
}

// checkEditorAsset checks an editor asset's metadata. A cover-uploads route
// takes cover images alone (its purpose may be left out), and a material's
// editor-assets route none.
func (a *api) checkEditorAsset(in reserveEditorAssetRequest, scope editorAssetScope) (name, ext, contentType string, err error) {
	if in.Model && (in.Purpose != "image" || imagecheck.ModelKey("x.model"+strings.ToLower(filepath.Ext(in.Name))) == "") {
		return "", "", "", huma.Error400BadRequest("model requires a still picture")
	}
	freeLimits, err := a.s.PlanLimits(store.PlanFree)
	if err != nil {
		return "", "", "", err
	}
	if scope.cover != (in.Purpose == "cover") {
		return "", "", "", huma.Error400BadRequest("a cover image goes through its item's cover-uploads route, and only there")
	}
	// A board is no upload: it is posted as board JSON (createMaterialBoard,
	// createBankQuestionBoard).
	if scope.bankID != "" && !scope.cover && in.Purpose != "image" {
		return "", "", "", huma.Error400BadRequest("a bank question's upload is an image")
	}
	name, ext, contentType, err = validateEditorAssetMetadata(in, freeLimits.StorageBytes, scope.limits)
	if err != nil {
		return "", "", "", huma.Error400BadRequest(err.Error())
	}
	return name, ext, contentType, nil
}

// completeAssetUpload verifies an uploaded editor asset and marks it ready.
// Like a source's complete it claims the upload and moves the object to its
// final key first, where it must be the declared size and type and open with
// its type's signature, and an image's header passes its checks (Q286) on a
// read-back that also makes a content image's thumbnail (a cover image needs
// none: cards show the image). A refused upload discards its pending asset at
// once, which releases the reservation and queues its keys for the reaper. A
// complete runs to its end once started.
func (a *api) completeAssetUpload(scopeFor assetScopeFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		scope, ok := scopeFor(w, r)
		if !ok {
			return
		}
		asset, err := a.finishEditorAssetUpload(context.WithoutCancel(r.Context()), scope, chi.URLParam(r, "uploadId"))
		if err != nil {
			answerError(w, r, err)
			return
		}
		writeJSON(w, http.StatusCreated, asset)
	}
}

func (a *api) finishEditorAssetUpload(ctx context.Context, scope editorAssetScope, uploadID string) (store.EditorAsset, error) {
	upload, err := a.s.GetEditorAssetUpload(ctx, uploadID)
	if err != nil {
		return store.EditorAsset{}, err
	}
	if upload.CreatedBy != userID(ctx) || !scope.owns(upload) {
		return store.EditorAsset{}, store.ErrNotFound
	}
	if upload.Status == "completed" {
		return a.s.FinalizeEditorAssetUpload(ctx, uploadID, "")
	}
	if upload.Status != "pending" {
		return store.EditorAsset{}, store.ErrEditorAssetUploadState
	}
	if a.blob == nil {
		return store.EditorAsset{}, errors.New("blob store not configured")
	}
	claim, err := a.s.ClaimUploadCompletion(ctx, uploadID, uploadCompleteLease())
	if errors.Is(err, store.ErrUploadState) {
		return a.s.FinalizeEditorAssetUpload(ctx, uploadID, "")
	}
	if err != nil {
		return store.EditorAsset{}, err
	}
	asset, image, err := a.verifyEditorAssetUpload(ctx, upload)
	if err != nil {
		if err := a.s.ReleaseFailedEditorAssetUpload(context.WithoutCancel(ctx), uploadID, claim); err != nil {
			log.Printf("release failed editor asset upload %s: %v", uploadID, err)
		}
		return store.EditorAsset{}, err
	}
	if image != nil && asset.Purpose == "image" {
		a.thumbnailEditorImages(ctx, []editorImage{{asset.ID, func() ([]byte, error) { return image, nil }}})
	}
	return asset, nil
}

// verifyEditorAssetUpload checks the landed object and finalizes the asset;
// an image's bytes come back for its thumbnail.
func (a *api) verifyEditorAssetUpload(ctx context.Context, upload store.EditorAssetUpload) (store.EditorAsset, []byte, error) {
	asset, err := a.s.GetEditorAsset(ctx, upload.AssetID)
	if err != nil {
		return store.EditorAsset{}, nil, err
	}
	key := upload.FinalPath
	modelKey := imagecheck.ModelKey(key)
	var etag string
	if modelKey != "" {
		key = upload.ObjectPath
		_, err = checkUploadHead(ctx, a.blob, upload.ID, key, upload.DeclaredSize, upload.ContentType)
	} else {
		info, e := storeUpload(ctx, a.blob, upload.ID, upload.ObjectPath, key, upload.DeclaredSize, upload.ContentType)
		etag, err = info.ETag, e
	}
	if err != nil {
		return store.EditorAsset{}, nil, err
	}
	ext := strings.ToLower(filepath.Ext(upload.FinalPath))
	var image []byte
	if imagePurpose(asset.Purpose) {
		// At most the plan image cap (2 MiB): read whole, for the header
		// check (Q286) and the thumbnail.
		spool, _, err := readBackUpload(ctx, a.blob, upload.ID, key, upload.DeclaredSize)
		if err != nil {
			return store.EditorAsset{}, nil, err
		}
		image, err = io.ReadAll(spool)
		dropSpool(spool)
		if err != nil {
			return store.EditorAsset{}, nil, err
		}
	}
	var model []byte
	if modelKey != "" {
		image, model, err = a.splitModelPicture(ctx, upload.CreatedBy, image)
		if err != nil {
			return store.EditorAsset{}, nil, err
		}
		if model == nil {
			return store.EditorAsset{}, nil, huma.Error400BadRequest("missing model")
		}
	}
	head := image
	if head == nil {
		err = bucketStep(ctx, upload.ID, "read", func(ctx context.Context) error {
			var err error
			head, err = a.blob.ReadPrefix(ctx, key, 512)
			return err
		})
		if err != nil {
			return store.EditorAsset{}, nil, err
		}
	}
	if !editorAssetSignatureAllowed(asset.Purpose, ext, head[:min(len(head), 512)]) {
		return store.EditorAsset{}, nil, huma.Error400BadRequest("uploaded content does not match its file type")
	}
	if image != nil {
		if err := imageRefusal(imagecheck.CheckEditorImage(bytes.NewReader(image))); err != nil {
			return store.EditorAsset{}, nil, err
		}
	}
	if model != nil {
		if _, err := a.blob.PutObjectOnce(ctx, modelKey, bytes.NewReader(model), "application/json", drawingCache); err != nil {
			return store.EditorAsset{}, nil, err
		}
		etag, err = a.blob.PutObjectOnce(ctx, upload.FinalPath, bytes.NewReader(image), upload.ContentType, drawingCache)
		if err != nil {
			return store.EditorAsset{}, nil, err
		}
	}
	asset, err = a.s.FinalizeEditorAssetUpload(ctx, upload.ID, etag)
	if err == nil && model != nil {
		// The combined body stays in incoming/ uncharged: drop it now rather
		// than at the bucket's one-day rule. A failure leaves it to that rule.
		if err := a.blob.Delete(context.WithoutCancel(ctx), upload.ObjectPath); err != nil {
			log.Printf("delete combined model upload %s: %v", upload.ID, err)
		}
	}
	return asset, image, err
}

// cancelAssetUpload gives up the caller's open editor-asset upload whose PUT
// failed: its pending asset goes now rather than at its deadline.
func (a *api) cancelAssetUpload(scopeFor assetScopeFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		scope, ok := scopeFor(w, r)
		if !ok {
			return
		}
		upload, err := a.s.GetEditorAssetUpload(r.Context(), chi.URLParam(r, "uploadId"))
		if err == nil && (upload.CreatedBy != uid(r) || !scope.owns(upload)) {
			err = store.ErrNotFound
		}
		if err == nil {
			err = a.s.MarkEditorAssetUploadExpired(r.Context(), upload.ID)
		}
		if err != nil {
			answerError(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}

// releaseEditorAssetUpload discards a failed upload's pending asset, which
// releases its reservation and queues its keys for the reaper.
func (a *api) releaseEditorAssetUpload(ctx context.Context, uploadID string) {
	if err := a.s.MarkEditorAssetUploadExpired(context.WithoutCancel(ctx), uploadID); err != nil {
		log.Printf("release failed editor asset upload %s: %v", uploadID, err)
	}
}

// maxEditorAssetCheck is the most distinct asset ids one check takes.
const maxEditorAssetCheck = 200

// editorAssetLink is a readable asset's answer: a fresh signed link and what
// the asset is.
type editorAssetLink struct {
	ModelURL    string    `json:"modelUrl,omitempty"`
	URL         string    `json:"url,omitempty"`
	ExpiresAt   time.Time `json:"expiresAt,omitzero"`
	Name        string    `json:"name"`
	Purpose     string    `json:"purpose"`
	ContentType string    `json:"contentType"`
	SizeBytes   int64     `json:"sizeBytes"`
	MaterialID  string    `json:"materialId"`
}

// checkedEditorAsset is one asset's answer to check: readable with its link,
// or {assetId, readable: false} for whatever resolve answers 404.
type checkedEditorAsset struct {
	modelKey string
	AssetID  string `json:"assetId"`
	Readable bool   `json:"readable"`
	*editorAssetLink
}

// checkEditorAssetAccess answers POST /api/editor-assets/check: per distinct id,
// in request order, whether the caller may read the asset, with a fresh link
// for each one they may. The browser checks a page's images and audio in one
// call instead of one resolve each.
func (a *api) checkEditorAssetAccess(w http.ResponseWriter, r *http.Request) {
	var req struct {
		IDs []string `json:"ids"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	if err := decode(r, &req); err != nil {
		answerError(w, r, huma.Error400BadRequest("the body is {\"ids\": [asset ids]}"))
		return
	}
	ids := make([]string, 0, len(req.IDs))
	seen := make(map[string]bool, len(req.IDs))
	for _, id := range req.IDs {
		if !seen[id] {
			seen[id] = true
			ids = append(ids, id)
		}
	}
	if len(ids) == 0 || len(ids) > maxEditorAssetCheck {
		answerError(w, r, huma.Error400BadRequest(fmt.Sprintf("name 1 to %d distinct asset ids", maxEditorAssetCheck)))
		return
	}
	checked, err := a.checkEditorAssets(r.Context(), uid(r), ids)
	if err != nil {
		a.fail(w, err)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, map[string]any{"assets": checked})
}

// resolveEditorAsset is check for one id, answering 404 for an asset the
// caller may not read. The MCP server reads assets through it.
func (a *api) resolveEditorAsset(w http.ResponseWriter, r *http.Request) {
	checked, err := a.checkEditorAssets(r.Context(), uid(r), []string{chi.URLParam(r, "assetId")})
	if err != nil {
		a.fail(w, err)
		return
	}
	if !checked[0].Readable {
		a.fail(w, store.ErrNotFound)
		return
	}
	if key := checked[0].modelKey; key != "" && r.URL.Query().Get("model") == "1" {
		signed, err := a.blob.PresignGetWithExpiry(r.Context(), key)
		if err != nil {
			a.fail(w, err)
			return
		}
		checked[0].ModelURL = signed.URL
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, struct {
		AssetID string `json:"assetId"`
		*editorAssetLink
	}{checked[0].AssetID, checked[0].editorAssetLink})
}

// checkEditorAssets answers each of the distinct ids, in order: readable, with
// a fresh link, by resolve's rule (editorAssetReadable), or not. The rows are
// read in one query, and a live asset of a material is readable as its
// material is, read for all of them in one more (ReadableMaterialIDs, the
// rule of EditorAssetReadable's material branch); the rest are asked one by
// one.
func (a *api) checkEditorAssets(ctx context.Context, userID string, ids []string) ([]checkedEditorAsset, error) {
	assets, err := a.s.GetEditorAssets(ctx, ids)
	if err != nil {
		return nil, err
	}
	var materialIDs []string
	for _, asset := range assets {
		if asset.Status == "ready" && !asset.Trashed && asset.MaterialID != "" {
			materialIDs = append(materialIDs, asset.MaterialID)
		}
	}
	readableMaterials := map[string]bool{}
	if len(materialIDs) > 0 {
		readable, err := a.s.ReadableMaterialIDs(ctx, userID, materialIDs)
		if err != nil {
			return nil, err
		}
		for _, id := range readable {
			readableMaterials[id] = true
		}
	}
	known := &materialAnswers{readable: readableMaterials, quizEditor: map[string]bool{}, trashReader: map[string]bool{}}
	checked := make([]checkedEditorAsset, 0, len(ids))
	for _, id := range ids {
		answer := checkedEditorAsset{AssetID: id}
		asset, ok := assets[id]
		if ok && asset.Status == "ready" {
			if answer.Readable, err = a.editorAssetReadable(ctx, userID, asset, known); err != nil {
				return nil, err
			}
		}
		if answer.Readable {
			answer.editorAssetLink = &editorAssetLink{
				Name: asset.Name, Purpose: asset.Purpose, ContentType: asset.ContentType, SizeBytes: asset.SizeBytes, MaterialID: asset.MaterialID,
			}
			// A board is JSON in its own row, read through /board.
			if asset.Purpose != "board" {
				if a.blob == nil {
					return nil, errors.New("blob store not configured")
				}
				signed, err := a.blob.PresignGetWithExpiry(ctx, asset.ObjectPath)
				if err != nil {
					return nil, err
				}
				answer.URL, answer.ExpiresAt = signed.URL, signed.ExpiresAt
				answer.modelKey = imagecheck.ModelKey(asset.ObjectPath)
			}
		}
		checked = append(checked, answer)
	}
	return checked, nil
}

// materialAnswers is what one check learned per material, so many assets of
// one material cost its queries once: whether the caller may read it (live
// materials, read for the whole batch up front), edits it as a quiz, and may
// read it from the Trash.
type materialAnswers struct {
	readable    map[string]bool
	quizEditor  map[string]bool
	trashReader map[string]bool
}

// remembered answers ask for materialID once per check.
func remembered(answers map[string]bool, materialID string, ask func() (bool, error)) (bool, error) {
	// Bank uploads have no material. Each has its own uploader.
	if materialID == "" {
		return ask()
	}
	if answer, ok := answers[materialID]; ok {
		return answer, nil
	}
	answer, err := ask()
	if err == nil {
		answers[materialID] = answer
	}
	return answer, err
}

// editorAssetReadable is resolve's rule for a ready asset. known holds the
// live materials the caller may read, which answer for a live asset of a
// material, and the answers asked so far in this check.
func (a *api) editorAssetReadable(
	ctx context.Context,
	userID string,
	asset store.EditorAsset,
	known *materialAnswers,
) (bool, error) {
	// A trashed asset stays hidden until its material's save restores it, but
	// for the editors of the quiz it belongs to, until it is purged (Epo
	// 2026-11-24): a canvas their tab kept comes back after a reload. A bank
	// question's upload shows its uploader before the question's save.
	if asset.Trashed {
		editor, err := remembered(known.quizEditor, asset.MaterialID, func() (bool, error) {
			return a.s.SeesTrashedAsset(ctx, userID, asset)
		})
		if err != nil || !editor {
			return false, err
		}
	}
	var readable bool
	var err error
	if asset.MaterialID != "" && !asset.Trashed {
		readable = known.readable[asset.MaterialID]
	} else {
		readable, err = a.s.EditorAssetReadable(ctx, userID, asset)
	}
	// A material opened from the Trash shows its images and audio.
	if err == nil && !readable && asset.MaterialID != "" {
		readable, err = remembered(known.trashReader, asset.MaterialID, func() (bool, error) {
			return a.s.MaterialInTrashFor(ctx, userID, asset.MaterialID)
		})
	}
	return readable, err
}

func editorAssetSignatureAllowed(purpose, ext string, data []byte) bool {
	rule, ok := editorAssetRules[purpose]
	if !ok {
		return false
	}
	if _, ok := rule[ext]; !ok {
		return false
	}
	has := func(prefix []byte) bool { return bytes.HasPrefix(data, prefix) }
	isISOBaseMedia := len(data) >= 12 && string(data[4:8]) == "ftyp"
	isoBrand := ""
	if isISOBaseMedia {
		isoBrand = string(data[8:12])
	}
	switch ext {
	case ".png":
		return has([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'})
	case ".jpg", ".jpeg":
		return has([]byte{0xff, 0xd8, 0xff})
	case ".gif":
		return has([]byte("GIF87a")) || has([]byte("GIF89a"))
	case ".webp":
		return len(data) >= 12 && has([]byte("RIFF")) && string(data[8:12]) == "WEBP"
	case ".gz":
		return has([]byte{0x1f, 0x8b})
	case ".mp3":
		return has([]byte("ID3")) || (len(data) >= 2 && data[0] == 0xff && data[1]&0xe0 == 0xe0)
	case ".wav":
		return len(data) >= 12 && has([]byte("RIFF")) && string(data[8:12]) == "WAVE"
	case ".ogg":
		return has([]byte("OggS"))
	case ".flac":
		return has([]byte("fLaC"))
	case ".aac":
		return len(data) >= 2 && data[0] == 0xff && data[1]&0xf6 == 0xf0
	case ".m4a":
		return isISOBaseMedia && (isoBrand == "M4A " || isoBrand == "M4B " || isoBrand == "f4a ")
	default:
		return false
	}
}
