package mcpserver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/assetthumb"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/boardjson"
	"github.com/samyung0/capy-notebook/server/internal/boardpictures"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/obs"
	"github.com/samyung0/capy-notebook/server/internal/questions"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Question canvases an agent draws (todo-canvas-question-mcp.md, Epo
// 2026-12-08): a canvas block in save_questions takes draw, the op list
// edit_canvas takes, alone for a new drawing or beside the block's kept board
// and image to change it. Before anything is written, collab applies each
// block's ops under the question board's rules (its kinds, everything inside
// the answer area) and draws its picture as Done would with its picture
// renderer (Epo 2026-12-10: every agent write redraws; no headless Chromium,
// todo-canvas-picture-renderer.md), and both are stored as new assets of the
// quiz or bank question, charged to the user; the block then names them as
// {type, board, image}. A refused op or a picture the renderer refuses saves
// nothing. The board is kept as board JSON in its asset row (Epo 2026-12-12),
// the picture in the bucket. Pictures (Epo 2026-12-10, P8) follow the workspace canvas's rule
// for agents: every image asset a drawing names, an image op's and each its
// block's sent pictures name, is one the question may use, checked here
// before collab or the bucket sees anything; the files of the pictures the
// board holds go with the ops (Options.Pictures, through the disk cache),
// and the block's pictures then name every picture the board holds.

// Pictures reads the files of a board's pictures for its draw
// (boardpictures.Pictures): each id on the board to its image asset, past
// the limits a *boardpictures.Refusal naming the picture.
type Pictures interface {
	Files(ctx context.Context, pictures map[string]string) (map[string][]byte, error)
}

// drawingsMax bounds the canvases one call draws.
const drawingsMax = 6

// drawBudget bounds a call's drawing (collab's edits and pictures, and the
// pictures' files), well inside the ~100 s an edge proxy holds a request
// open.
const drawBudget = 60 * time.Second

// drawing is a canvas block of a question being saved that carries draw.
type drawing struct {
	// question is the question's place in the call, from 0.
	question int
	block    map[string]any
	ops      []map[string]any
	// kept is the block's board asset, which the ops change; "" draws on a
	// new board.
	kept string
	// board and image are the drawing made: the board kept in its row, the
	// image's picture stored by putDrawn.
	board, image store.AgentAsset
	picture      []byte
	// pictures are the block's pictures after the ops: each picture's id on
	// the board to its image asset.
	pictures map[string]any
}

// where names the drawing for a refusal.
func (d *drawing) where() string { return fmt.Sprintf("question %d's canvas", d.question+1) }

// imageIDs are the image assets the drawing names: its ops' and its block's
// sent pictures'.
func (d *drawing) imageIDs() []string {
	var ids []string
	for _, op := range d.ops {
		ids = append(ids, opAssets(op)...)
	}
	return append(ids, slices.Collect(maps.Values(questions.CanvasPictures(d.block)))...)
}

// takeDrawings takes draw out of every canvas block of the questions (their
// opening text, groups and parts), checking its shape; the blocks stay in
// place for the drawings to fill.
func takeDrawings(qs []any) ([]*drawing, error) {
	var found []*drawing
	for i, raw := range qs {
		q, _ := raw.(map[string]any)
		for _, blocks := range canvasLists(q) {
			for _, raw := range blocks {
				b, _ := raw.(map[string]any)
				given, ok := b["draw"]
				if !ok || b["type"] != "canvas" {
					continue
				}
				delete(b, "draw")
				d := &drawing{question: i, block: b}
				list, _ := given.([]any)
				if len(list) == 0 {
					return nil, refusal(d.where() + ": draw lists at least one op; nothing was saved")
				}
				if len(list) > agenttools.MCPCanvasOpsMax {
					return nil, refusal(fmt.Sprintf("%s: draw takes at most %d ops; nothing was saved",
						d.where(), agenttools.MCPCanvasOpsMax))
				}
				for _, op := range list {
					m, ok := op.(map[string]any)
					if !ok {
						return nil, refusal(d.where() + ": each op of draw is an object; nothing was saved")
					}
					d.ops = append(d.ops, m)
				}
				_, board := b["board"]
				_, image := b["image"]
				if board != image {
					return nil, refusal(d.where() + ": a drawn canvas keeps both its board and its image, " +
						"or neither for a new drawing; nothing was saved")
				}
				d.kept, _ = b["board"].(string)
				if board && d.kept == "" {
					return nil, refusal(d.where() + ": board is the canvas's board asset id; nothing was saved")
				}
				found = append(found, d)
			}
		}
	}
	if len(found) > drawingsMax {
		return nil, refusal(fmt.Sprintf("draw goes in at most %d canvases a call: save the rest in another call; "+
			"nothing was saved", drawingsMax))
	}
	return found, nil
}

// canvasLists are the block lists of a question that hold canvases: its
// opening text, its groups' and its parts' text.
func canvasLists(q map[string]any) [][]any {
	stem, _ := q["stem"].([]any)
	lists := [][]any{stem}
	for _, key := range []string{"groups", "parts"} {
		items, _ := q[key].([]any)
		for _, raw := range items {
			item, _ := raw.(map[string]any)
			blocks, _ := item["blocks"].([]any)
			lists = append(lists, blocks)
		}
	}
	return lists
}

// drawRules say which assets a call's drawings may use: own, a kept board
// of the question's; picture, an image its board shows (imageIDs).
type drawRules struct {
	own     func(question int, asset store.EditorAsset) bool
	picture func(ctx context.Context, question int, asset store.EditorAsset) bool
	// refused ends the refusal of an asset picture turns down.
	refused string
}

// drawCanvases makes each drawing: its kept board (one own admits for its
// question) read, every image it names checked, the ops applied with the
// files of the pictures the board holds, the board and its picture checked
// against the user's caps. Nothing is stored.
func (t *tools) drawCanvases(ctx context.Context, c *call, drawings []*drawing, rules drawRules) error {
	if len(drawings) == 0 {
		return nil
	}
	if t.pictures == nil {
		return errors.New("mcpserver: no board pictures reader")
	}
	ctx, cancel := context.WithTimeout(ctx, drawBudget)
	defer cancel()
	limits, err := t.store.PayerPlanLimits(ctx, c.userID)
	if err != nil {
		return err
	}
	for _, d := range drawings {
		var kept json.RawMessage
		if d.kept != "" {
			if kept, err = t.keptBoard(ctx, d, rules.own); err != nil {
				return err
			}
		}
		named, err := t.checkPictures(ctx, d, rules)
		if err != nil {
			return err
		}
		shown, err := t.shownPictures(ctx, d, kept, named)
		if err != nil {
			return err
		}
		files, err := t.pictures.Files(ctx, shown)
		var over *boardpictures.Refusal
		if errors.As(err, &over) {
			return refusal(fmt.Sprintf("%s: %s; nothing was saved", d.where(), over))
		}
		if err != nil {
			return failed(err, d.where()+"'s pictures could not be read; nothing was saved")
		}
		board, err := t.store.EditQuestionBoard(ctx, kept, d.ops, files)
		var refused *store.EditRefusal
		if errors.As(err, &refused) && refused.Code == store.PictureRefused {
			return refusal(fmt.Sprintf("%s: its picture could not be drawn: %s; nothing was saved", d.where(), refused.Message))
		}
		if err != nil {
			return drawRefusal(d, err)
		}
		if d.pictures, err = boardPictures(d, board.Records, named); err != nil {
			return err
		}
		checked, err := boardjson.Check(board.Board)
		if errors.Is(err, boardjson.ErrTooBig) {
			return refusal(fmt.Sprintf("%s: the drawing would be %d bytes, over a canvas's %d; draw less; nothing was saved",
				d.where(), len(board.Board), fieldlimits.DrawingBoardBytes))
		}
		if err != nil {
			return failed(err, d.where()+" could not be drawn; nothing was saved")
		}
		picture := board.Picture
		if cap := limits.EditorAssetBytes("image"); int64(len(picture)) > cap {
			return refusal(fmt.Sprintf("%s: its picture is %d bytes, over the user's image cap of %d; nothing was saved",
				d.where(), len(picture), cap))
		}
		d.board = store.DrawnBoard(checked)
		d.image = store.DrawnAsset("image", "canvas.webp", "image/webp", ".webp", int64(len(picture)))
		d.picture = picture
	}
	return nil
}

// checkPictures checks every image asset a drawing names (imageIDs), its
// ops' and its block's sent pictures', as the workspace canvas's agent
// writes check theirs: each an image the question may use, ready, within a
// canvas picture's bytes, a PNG, JPEG, GIF or WebP. One that is gone passes,
// shown as missing (Epo 2026-12-10: a save never fails on a reference it
// cannot resolve). It answers the ones the ops name.
func (t *tools) checkPictures(ctx context.Context, d *drawing, rules drawRules) (map[string]bool, error) {
	ids := slices.Compact(slices.Sorted(slices.Values(d.imageIDs())))
	rows, err := t.store.EditorAssetsByID(ctx, ids)
	if err != nil {
		return nil, err
	}
	for _, id := range ids {
		asset, ok := rows[id]
		switch {
		case !ok:
		case asset.Purpose != "image", asset.Status != "ready", !rules.picture(ctx, d.question, asset):
			return nil, refusal(fmt.Sprintf("%s: asset %q %s; nothing was saved", d.where(), id, rules.refused))
		case asset.SizeBytes > boardcatalog.PictureBytesMax:
			return nil, refusal(fmt.Sprintf("%s: %s; nothing was saved", d.where(), boardcatalog.OpPictureOver(id, asset.SizeBytes)))
		case !boardcatalog.PictureType(asset.ContentType):
			return nil, refusal(fmt.Sprintf("%s: %s; nothing was saved", d.where(), boardcatalog.OpPictureType(id)))
		}
	}
	named := map[string]bool{}
	for _, op := range d.ops {
		for _, id := range opAssets(op) {
			named[id] = true
		}
	}
	return named, nil
}

// shownPictures are the pictures whose files the drawing's draw takes, each
// id on the board to its image asset: those the kept board holds that the
// block's sent pictures map, and the ones the ops name, by their own id. A
// new board holds only the ops'.
func (t *tools) shownPictures(ctx context.Context, d *drawing, kept json.RawMessage, named map[string]bool) (map[string]string, error) {
	shown := map[string]string{}
	if sent := questions.CanvasPictures(d.block); kept != nil && len(sent) > 0 {
		board, err := t.store.ReadQuestionBoard(ctx, kept)
		if err != nil {
			return nil, drawRefusal(d, err)
		}
		held, err := boardPictureIDs(board.Records)
		if err != nil {
			return nil, err
		}
		for _, id := range held {
			if sent[id] != "" {
				shown[id] = sent[id]
			}
		}
	}
	for id := range named {
		shown[id] = id
	}
	return shown, nil
}

// opAssets are the assets an op names: an image record's, or an image block's
// in a note record.
func opAssets(v any) []string {
	var out []string
	switch v := v.(type) {
	case map[string]any:
		for key, value := range v {
			if asset, ok := value.(string); ok && key == "asset" {
				out = append(out, asset)
				continue
			}
			out = append(out, opAssets(value)...)
		}
	case []any:
		for _, value := range v {
			out = append(out, opAssets(value)...)
		}
	}
	return out
}

// boardPictures is the block's pictures after its ops: every picture the
// board holds, by the asset the block's sent pictures name for it, else
// itself when an op named it. Any other is refused, naming it: the block
// lost the pictures it kept.
func boardPictures(d *drawing, records []json.RawMessage, named map[string]bool) (map[string]any, error) {
	held, err := boardPictureIDs(records)
	if err != nil {
		return nil, err
	}
	sent := questions.CanvasPictures(d.block)
	out := map[string]any{}
	for _, id := range held {
		switch {
		case sent[id] != "":
			out[id] = sent[id]
		case named[id]:
			out[id] = id
		default:
			return nil, refusal(fmt.Sprintf("%s: the picture %s on its board is not in the block's pictures: "+
				"keep the block's pictures as fetch shows them; nothing was saved", d.where(), id))
		}
	}
	return out, nil
}

// boardPictureIDs are the pictures a board's records hold, by their id on
// the board: an image record's asset, or a note's image block's.
func boardPictureIDs(records []json.RawMessage) ([]string, error) {
	var ids []string
	var walk func(v any)
	walk = func(v any) {
		switch v := v.(type) {
		case map[string]any:
			if id, ok := v["asset"].(string); ok && v["type"] == "image" {
				ids = append(ids, id)
			}
			for _, value := range v {
				walk(value)
			}
		case []any:
			for _, value := range v {
				walk(value)
			}
		}
	}
	for _, raw := range records {
		var record any
		if err := json.Unmarshal(raw, &record); err != nil {
			return nil, err
		}
		walk(record)
	}
	return ids, nil
}

// keptBoard reads a drawing's kept board, which must be one own admits.
func (t *tools) keptBoard(ctx context.Context, d *drawing, own func(question int, asset store.EditorAsset) bool) (json.RawMessage, error) {
	asset, err := t.store.GetEditorAsset(ctx, d.kept)
	if errors.Is(err, store.ErrNotFound) || (err == nil && (asset.Purpose != "board" || asset.Status != "ready" || !own(d.question, asset))) {
		return nil, refusal(fmt.Sprintf("%s: board %s is not this question's canvas board: keep the board and image "+
			"fetch shows for it, or leave both out to draw on a new board; nothing was saved", d.where(), d.kept))
	}
	if err != nil {
		return nil, err
	}
	return t.store.EditorAssetBoard(ctx, asset.ID)
}

// drawRefusal words collab's refusal of a drawing's ops for the agent, with
// the records as they are now for a stale seen; anything else is a failure.
func drawRefusal(d *drawing, err error) error {
	var edit *store.EditRefusal
	if !errors.As(err, &edit) {
		return failed(err, d.where()+" could not be drawn; nothing was saved")
	}
	text := d.where() + ": " + string(edit.Code) + ": " + edit.Message
	if len(edit.Details) > 0 && string(edit.Details) != "null" {
		details := string(edit.Details)
		if len(details) > pageRoom {
			details = cut(details, pageRoom) + " … (cut: fetch reads the question's canvas)"
		}
		// A stale seen's details are the records as they are now; an area
		// refusal's, the record and the area.
		label := "Details: "
		if edit.Code == "stale" {
			label = "As they are now: "
		}
		text += "\n" + label + details
	}
	return refusal(text + "\nNothing was saved.")
}

// putDrawn stores each drawing's picture and points its block at its board
// and picture; the board goes in with the asset rows (drawnAssets). On error
// nothing is left stored.
func (t *tools) putDrawn(ctx context.Context, drawings []*drawing) error {
	if t.blob == nil {
		return errors.New("mcpserver: no blob store for a canvas's picture")
	}
	for i, d := range drawings {
		if _, err := t.blob.PutObjectOnce(ctx, d.image.ObjectPath, bytes.NewReader(d.picture), d.image.ContentType, ""); err != nil {
			t.dropDrawn(ctx, drawings[:i])
			return err
		}
		d.block["board"], d.block["image"] = d.board.ID, d.image.ID
		if len(d.pictures) > 0 {
			d.block["pictures"] = d.pictures
		} else {
			delete(d.block, "pictures")
		}
	}
	return nil
}

// dropDrawn deletes the stored pictures of drawings no asset row took.
func (t *tools) dropDrawn(ctx context.Context, drawings []*drawing) {
	for _, d := range drawings {
		if d.image.ObjectPath != "" {
			_ = t.blob.Delete(context.WithoutCancel(ctx), d.image.ObjectPath)
		}
	}
}

// drawnAssets are the asset rows of drawings.
func drawnAssets(drawings []*drawing) []store.AgentAsset {
	assets := make([]store.AgentAsset, 0, 2*len(drawings))
	for _, d := range drawings {
		assets = append(assets, d.board, d.image)
	}
	return assets
}

// quizInfo is GET /api/materials/{id} as a quiz draw reads it.
type quizInfo struct {
	Kind         store.MaterialKind `json:"kind"`
	Capabilities struct {
		CanEditContent bool `json:"canEditContent"`
	} `json:"capabilities"`
}

// drawQuiz makes and stores the drawings of a save_questions call on a quiz
// before the retrieval service writes its questions: the route admits the
// user's read, and only one who edits the quiz draws on it. The assets are
// the quiz's own, as the write's check wants; a write refused after them
// drops them (dropQuizDrawn).
func (t *tools) drawQuiz(ctx context.Context, c *call, args map[string]any, drawings []*drawing) error {
	quizID, _ := args["quiz_id"].(string)
	if quizID == "" {
		return refusal("A new quiz has no canvases to draw on yet: create it with each canvas block empty " +
			`({"type": "canvas"}), then save the questions again with quiz_id and draw; nothing was saved`)
	}
	var quiz quizInfo
	if err := t.get(ctx, c, pathOf("materials", quizID), nil, &quiz); err != nil {
		return failed(err, "nothing was saved")
	}
	if quiz.Kind != store.MaterialQuiz {
		return refusal("quiz_id: " + quizID + " is not a quiz; nothing was saved")
	}
	if !quiz.Capabilities.CanEditContent {
		return refusal("The user can read quiz " + quizID + " but not edit it; nothing was saved")
	}
	quizOwn := func(_ int, asset store.EditorAsset) bool { return asset.MaterialID == quizID }
	err := t.drawCanvases(ctx, c, drawings, drawRules{
		own:     quizOwn,
		picture: func(_ context.Context, question int, asset store.EditorAsset) bool { return quizOwn(question, asset) },
		refused: "is not an image uploaded to this quiz: upload it with create_upload_link and the quiz's id as " +
			"material_id, then use the asset id its PUT answered",
	})
	if err != nil {
		return err
	}
	if err := t.putDrawn(ctx, drawings); err != nil {
		return failed(err, "nothing was saved")
	}
	assets := drawnAssets(drawings)
	if _, err := t.store.EnsureAgentAssets(ctx, c.userID, quizID, assets); err != nil {
		t.dropDrawn(ctx, drawings)
		return failed(storeRefusal(err), "nothing was saved")
	}
	return nil
}

// dropQuizDrawn deletes the drawn assets of a quiz write the retrieval
// service refused, so they are no longer charged or listed; their objects
// go with their rows (the blob reaper). A failure only leaves them for the
// quiz's next save to trash, so it is logged.
func (t *tools) dropQuizDrawn(ctx context.Context, c *call, quizID string, drawings []*drawing) {
	assets := drawnAssets(drawings)
	ids := make([]string, len(assets))
	for i, asset := range assets {
		ids[i] = asset.ID
	}
	if err := t.store.DropAgentAssets(context.WithoutCancel(ctx), c.userID, quizID, ids); err != nil {
		obs.Log(ctx).Warn("mcp refused quiz write left its drawn canvases", "quiz_id", quizID,
			"error", obs.ScrubText(err.Error()))
	}
}

// storeRefusal words a store refusal of a drawing's assets: the user's
// storage is full, or the quiz is gone.
func storeRefusal(err error) error {
	switch {
	case errors.Is(err, store.ErrStorageQuotaExceeded):
		return refusal("The user's storage is full, so the canvases could not be stored; nothing was saved")
	case errors.Is(err, store.ErrNotFound):
		return refusal("The quiz is gone or in the trash; nothing was saved")
	}
	return err
}

// Every drawn canvas an agent meets is one id (Epo 2026-12-10): a question
// canvas's board asset or a member's drawing (drawingPrefix), and fetch on
// it reads its board's records with a link to its picture in metadata
// (image_url) and the picture after the first page's JSON (no cursor or
// block_id, so paging and record reads do not resend it); image says whether
// it follows.

// drawingPrefix starts a drawn answer's id, the one {drawing: id} names.
const drawingPrefix = "dr_"

// fetchQuestionBoard is fetch on a drawn canvas's board asset (the board id
// a quiz's or bank's question JSON names), so draw can change it, with the
// picture its question names beside it (store.QuestionCanvasImage), admitted
// by its resolve route and linked hour-stable as a drawing's imageUrl is.
func (t *tools) fetchQuestionBoard(ctx context.Context, c *call, id, block, cursor string) (any, error) {
	asset, err := t.readAsset(ctx, c, id)
	if err != nil {
		return nil, err
	}
	if asset.Purpose != "board" {
		return nil, refusal("asset " + id + " is " + asset.Purpose + ": fetch reads a question canvas's board " +
			"(its block's board id); view_pages shows an image")
	}
	stored, err := t.store.EditorAssetBoard(ctx, asset.ID)
	if err != nil {
		return nil, err
	}
	out, err := t.boardRecords(ctx, stored, block, cursor)
	if err != nil {
		return nil, err
	}
	out.ID, out.Title, out.Kind = asset.ID, "Question canvas", "question_canvas"
	if asset.MaterialID != "" {
		out.URL = t.itemURL("materials", asset.MaterialID)
	}
	imageID, err := t.store.QuestionCanvasImage(ctx, asset)
	if err != nil || imageID == "" {
		return out, err
	}
	image, err := t.readAsset(ctx, c, imageID)
	if err != nil {
		return nil, err
	}
	link, err := t.blob.PresignStableGet(ctx, image.ObjectPath)
	if err != nil {
		return nil, err
	}
	out.Metadata["image_id"], out.Metadata["image_url"] = image.ID, link
	if block == "" && cursor == "" {
		showPicture(ctx, c, out, "image/jpeg", func() ([]byte, error) {
			raw, err := t.readBlob(ctx, image.ObjectPath, fieldlimits.DrawnPictureBytes)
			if err != nil {
				return nil, err
			}
			return assetthumb.Fit(ctx, raw, figureEdge, figureQuality)
		})
	}
	return out, nil
}

// drawingLinks is GET /api/drawings/{id} as fetch reads it.
type drawingLinks struct {
	ImageURL *string `json:"imageUrl"`
}

// fetchDrawing is fetch on a member's drawn answer: GET /api/drawings/{id}
// admits the read as the app does (the member who drew it, and an
// assignment's class's owner, editors and teaching assistants), its attempt
// is held back as get_assignment's is, and its board reads as a question
// canvas's does, with its kept picture as get_assignment sends it and the
// route's hour-stable link to it. A drawing kept without a picture says
// image false.
func (t *tools) fetchDrawing(ctx context.Context, c *call, id, block, cursor string) (any, error) {
	var links drawingLinks
	if err := t.get(ctx, c, pathOf("drawings", id), nil, &links); err != nil {
		return nil, err
	}
	d, err := t.store.ReadableDrawing(ctx, c.userID, id)
	if errors.Is(err, store.ErrNotFound) {
		return nil, refusal("not found or not allowed")
	}
	if err != nil {
		return nil, err
	}
	if err := t.heldBack(ctx, c, d.AttemptID); err != nil {
		return nil, err
	}
	// An assignment's drawing is logged against it; a practice one is its
	// drawer's alone.
	assignment, err := t.store.MCPAttemptAssignment(ctx, d.AttemptID)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	if assignment != "" {
		c.touch(aimAt(ctx, t.store, assignmentItem(assignment)).WorkspaceID, assignmentItem(assignment))
	}
	stored, err := t.store.DrawingBoard(ctx, d.ID)
	if err != nil {
		return nil, err
	}
	out, err := t.boardRecords(ctx, stored, block, cursor)
	if err != nil {
		return nil, err
	}
	out.ID, out.Title, out.Kind = d.ID, "Drawn answer", "drawing"
	out.Metadata["part_id"] = d.PartID
	if links.ImageURL != nil && d.ImageKey != "" {
		out.Metadata["image_url"] = *links.ImageURL
		if block == "" && cursor == "" {
			showPicture(ctx, c, out, d.ImageType, func() ([]byte, error) {
				return t.readBlob(ctx, d.ImageKey, fieldlimits.DrawingImageBytes)
			})
		}
	}
	return out, nil
}

// showPicture puts a drawn canvas's picture after fetch's JSON and says so
// (image true); one that cannot be read just now is left out and logged, and
// the records still read.
func showPicture(ctx context.Context, c *call, out fetchOut, mime string, read func() ([]byte, error)) {
	data, err := read()
	if err != nil {
		obs.Log(ctx).Warn("mcp drawn canvas picture unreadable", "id", out.ID, "error", obs.ScrubText(err.Error()))
		return
	}
	c.content = append(c.content, &mcp.ImageContent{Data: data, MIMEType: mime})
	out.Metadata["image"] = true
}

// boardRecords reads a drawn canvas's stored board through collab: its
// answer area and its records in z-order a page at a time, as a canvas reads,
// or with block one record whole. Its metadata says image false until
// showPicture puts the picture after the JSON.
func (t *tools) boardRecords(ctx context.Context, stored json.RawMessage, block, cursor string) (fetchOut, error) {
	board, err := t.store.ReadQuestionBoard(ctx, stored)
	if err != nil {
		return fetchOut{}, err
	}
	var out fetchOut
	if block != "" {
		at := slices.IndexFunc(board.Records, func(record json.RawMessage) bool {
			var named struct {
				ID string `json:"id"`
			}
			return json.Unmarshal(record, &named) == nil && named.ID == block
		})
		if at < 0 {
			return fetchOut{}, refusal("The canvas has no record " + block + ": fetch it for its record ids.")
		}
		if out, err = recordPage(board.Records[at], block, board.Version, cursor); err != nil {
			return fetchOut{}, err
		}
	} else if out, err = questionRecords(board, cursor); err != nil {
		return fetchOut{}, err
	}
	out.Metadata["area"], out.Metadata["image"] = board.Area, false
	return out, nil
}

// questionRecords is a page of a question canvas's records from the cursor,
// a place in z-order, fitted as canvasPage fits a canvas's.
func questionRecords(board store.QuestionBoard, cursor string) (fetchOut, error) {
	from := 0
	if cursor != "" {
		n, err := strconv.Atoi(cursor)
		if err != nil || n < 0 || n >= len(board.Records) || strconv.Itoa(n) != cursor {
			return fetchOut{}, refusal("The cursor is not one this read gave.")
		}
		from = n
	}
	records := board.Records[from:]
	for len(records) > 1 && textSize(records) > pageRoom {
		records = records[:len(records)*3/4]
	}
	if len(records) == 1 && textSize(records) > pageRoom {
		records = []json.RawMessage{cutRecord(records[0])}
	}
	out := fetchOut{Text: compact(records), Metadata: map[string]any{
		"format": "records", "version": board.Version, "bounds": board.Bounds, "count": board.Count,
	}}
	if next := from + len(records); next < len(board.Records) {
		out.NextCursor = strconv.Itoa(next)
	}
	return out, nil
}
