// Package materialdoc owns the persisted Plate document contract used by
// materials. Generic Plate nodes remain open-ended; custom study nodes match
// src/features/materials/document.ts exactly.
package materialdoc

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/samyung0/capy-notebook/server/internal/embeds"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

const (
	SchemaVersion    = 1
	MaxDocumentBytes = 2 << 20
	MaxDepth         = 16
	MaxNodes         = 10000
	// depthCeiling bounds recursion while decoding untrusted JSON. It is not a
	// product limit: MaxDepth gates writes only, so a document seeded outside
	// the write paths or predating a limit change stays readable.
	depthCeiling = 1024
	// HTMLEmbedType is the interactive HTML block: a top-level void holding
	// one snippet of at most HTMLEmbedMaxBytes, at most HTMLEmbedMaxCount per
	// document (the embed catalog's limits).
	HTMLEmbedType     = "html_embed"
	HTMLEmbedMaxBytes = embeds.HTMLEmbedMaxBytes
	HTMLEmbedMaxCount = embeds.HTMLEmbedMaxCount
	// FilmType is a film a note shows: a top-level void naming its file.
	FilmType = "film"
)

var (
	ErrInvalid = errors.New("invalid material document")
	// ErrLimitExceeded marks a structurally valid document that breaches a
	// product cap. It satisfies errors.Is(err, ErrInvalid) so the request
	// mappings that already answer 400 for rejected writes keep working.
	ErrLimitExceeded = fmt.Errorf("%w: exceeds a document limit", ErrInvalid)
)

var (
	youtubeVideoID = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
	// mediaWidth is the one width a resizable block (image, YouTube video,
	// film, Mermaid, chart, graph) stores: what MediaFrame's resize handles write, a
	// whole percentage from 20 to 100. Mirrors MEDIA_WIDTH in the Node validator.
	mediaWidth = regexp.MustCompile(`^(?:[2-9][0-9]|100)%$`)
	// columnWidth is a column's width as the editor writes it: the layout
	// presets, or Plate's column normalizer writing a float ("49.9995%"). A
	// plain decimal percentage above 0 and at most 100, as JavaScript writes a
	// number. Mirrors COLUMN_WIDTH in the browser's document check.
	columnWidth = regexp.MustCompile(`^(?:100|[1-9][0-9]?(?:\.[0-9]*[1-9])?|0\.[0-9]*[1-9])%$`)
)

// Envelope is the generic versioned JSON value persisted in materials.content.
type Envelope struct {
	SchemaVersion int              `json:"schemaVersion"`
	Value         []map[string]any `json:"value"`
}

type DocumentMetrics struct {
	SizeBytes int
	NodeCount int
	MaxDepth  int
}

// LimitError reports the first product cap the document breaches. Only write
// paths call it. Reads deliberately do not, because refusing to decode an
// already-persisted document would hide content the user cannot otherwise
// reach, including the deletions needed to bring it back under the cap.
func (m DocumentMetrics) LimitError() error {
	switch {
	case m.SizeBytes > MaxDocumentBytes:
		return fmt.Errorf("%w: %d bytes over %d", ErrLimitExceeded, m.SizeBytes, MaxDocumentBytes)
	case m.NodeCount > MaxNodes:
		return fmt.Errorf("%w: %d nodes over %d", ErrLimitExceeded, m.NodeCount, MaxNodes)
	case m.MaxDepth > MaxDepth:
		return fmt.Errorf("%w: nesting depth %d over %d", ErrLimitExceeded, m.MaxDepth, MaxDepth)
	}
	return nil
}

// Card is the API projection of one authored flashcard: each face's text and
// at most one visual, a picture or a film (Epo 2026-12-18). Scheduling state
// remains relational and is intentionally not part of the document.
type Card struct {
	ID        string     `json:"id"`
	Front     string     `json:"front"`
	Back      string     `json:"back"`
	Image     *CardImage `json:"image,omitempty" doc:"The front's picture; never with film"`
	Film      *CardFilm  `json:"film,omitempty" doc:"The front's film; never with image"`
	BackImage *CardImage `json:"backImage,omitempty" doc:"The back's picture; never with backFilm"`
	BackFilm  *CardFilm  `json:"backFilm,omitempty" doc:"The back's film; never with backImage"`
}

// HasVisual holds when either face shows a picture or a film.
func (c Card) HasVisual() bool {
	return c.Image != nil || c.Film != nil || c.BackImage != nil || c.BackFilm != nil
}

// Blank holds for a card with no text and no visual: a new set's placeholder,
// which study skips.
func (c Card) Blank() bool {
	return strings.TrimSpace(c.Front) == "" && strings.TrimSpace(c.Back) == "" && !c.HasVisual()
}

// ShowsPicture holds when either face shows the editor asset.
func (c Card) ShowsPicture(assetID string) bool {
	return (c.Image != nil && c.Image.AssetID == assetID) || (c.BackImage != nil && c.BackImage.AssetID == assetID)
}

// ShowsFilm holds when either face links the film file.
func (c Card) ShowsFilm(fileID string) bool {
	return (c.Film != nil && c.Film.FileID == fileID) || (c.BackFilm != nil && c.BackFilm.FileID == fileID)
}

// CardImage is a card face's picture. It names an editor asset of the set,
// like a quiz image block.
type CardImage struct {
	AssetID string `json:"assetId"`
}

// CardFilm is a card face's film: a live link to a film file by id, read with
// the reader's own access, like a note's film block.
type CardFilm struct {
	FileID string `json:"fileId"`
}

// A card's front and back caps (fieldlimits), in runes: the card dialog, the
// agent's card commands and the item create API stop at them; a stored set
// holds up to twice them, as two people typing in one face at once may pass a
// cap (Epo 2026-11-22), and the collaboration server stores the same.
const (
	MaxCardFrontRunes = fieldlimits.CardFront
	MaxCardBackRunes  = fieldlimits.CardBack
)

// ValidateCardText checks a card a writer builds from text (the agent's card
// commands, generated sets, the create API) against the caps, to refuse it
// with a clear error before the document check.
func ValidateCardText(front, back string) error {
	return cardTextWithin(front, back, MaxCardFrontRunes, MaxCardBackRunes)
}

// ValidateHeldCardText checks a card side a writer rewrites against twice the
// caps, what a stored set holds; the collaboration server holds the rewrite
// to the cap against what the card held.
func ValidateHeldCardText(front, back string) error {
	return cardTextWithin(front, back, fieldlimits.Merged(MaxCardFrontRunes), fieldlimits.Merged(MaxCardBackRunes))
}

// cardCountWithin refuses a set of more than most cards: a new set stops at
// fieldlimits.CardCount (FlashcardsDocument), a stored one at twice it.
func cardCountWithin(count, most int) error {
	if count > most {
		return fmt.Errorf("a flashcard set holds at most %d cards", most)
	}
	return nil
}

func cardTextWithin(front, back string, frontMax, backMax int) error {
	if utf8.RuneCountInString(front) > frontMax {
		return fmt.Errorf("a flashcard front holds at most %d characters", frontMax)
	}
	if utf8.RuneCountInString(back) > backMax {
		return fmt.Errorf("a flashcard back holds at most %d characters", backMax)
	}
	return nil
}

func Empty() Envelope {
	return Envelope{
		SchemaVersion: SchemaVersion,
		Value: []map[string]any{{
			"type":     "p",
			"id":       newID("block"),
			"children": []any{textLeaf("")},
		}},
	}
}

func marshalCanonicalJSON(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	encoded := bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'})
	// Match JSON.stringify for the two JavaScript line-separator characters
	// that encoding/json escapes even when HTML escaping is disabled.
	encoded = bytes.ReplaceAll(encoded, []byte(`\u2028`), []byte("\u2028"))
	encoded = bytes.ReplaceAll(encoded, []byte(`\u2029`), []byte("\u2029"))
	return encoded, nil
}

func Marshal(doc Envelope) (string, error) {
	projection, err := NewProjection(doc)
	if err != nil {
		return "", err
	}
	if err := projection.Metrics.LimitError(); err != nil {
		return "", err
	}
	return projection.Raw, nil
}

// Projection is a document validated and canonicalized once: the JSON to
// store, its metrics, and the value it was serialized from, which the store
// reads the kind check, references and assets from instead of parsing Raw
// again (a near-limit note is 2 MiB).
type Projection struct {
	Raw     string
	Metrics DocumentMetrics
	value   []map[string]any
}

// NewProjection canonicalizes structurally valid content without applying
// product caps: the collaboration service already enforces those caps and
// permits valid shrink-only recovery for documents that start over a limit.
// Its figures are checked as a room holds them (a room's projection; a write
// from outside a room runs ValidateKind too).
func NewProjection(doc Envelope) (Projection, error) {
	if err := validate(doc, true); err != nil {
		return Projection{}, err
	}
	doc.Value = stripRuntimeCommentMarks(doc.Value)
	b, err := marshalCanonicalJSON(doc)
	if err != nil {
		return Projection{}, err
	}
	return Projection{Raw: string(b), Metrics: measure(b, doc.Value), value: doc.Value}, nil
}

// ValidateKind is ValidateKind for the projection's value.
func (p Projection) ValidateKind(kind string) error {
	return validateKind(p.value, kind)
}

// MaterialRefs is ExtractMaterialRefs for the projection's value.
func (p Projection) MaterialRefs() []MaterialRef {
	return materialRefs(p.value)
}

// EditorAssetIDs is EditorAssetIDs for the projection's value.
func (p Projection) EditorAssetIDs() []string {
	return editorAssetIDs(p.value)
}

// CanvasPictureIDs is CanvasPictureIDs for the projection's value.
func (p Projection) CanvasPictureIDs() [][]string {
	return canvasPictureIDs(p.value)
}

// Metrics validates a canonical document and returns the serialized size and
// shape metrics used by storage accounting and the editor properties view. The
// caps are not applied here; write paths pair this with metrics.LimitError.
func Metrics(raw string) (DocumentMetrics, error) {
	doc, err := Parse(raw)
	if err != nil {
		return DocumentMetrics{}, err
	}
	normalized := stripRuntimeCommentMarks(doc.Value)
	encoded, err := marshalCanonicalJSON(Envelope{
		SchemaVersion: doc.SchemaVersion,
		Value:         normalized,
	})
	if err != nil {
		return DocumentMetrics{}, err
	}
	return measure(encoded, normalized), nil
}

func measure(encoded []byte, nodes []map[string]any) DocumentMetrics {
	metrics := DocumentMetrics{SizeBytes: len(encoded)}
	for _, node := range nodes {
		measureNode(node, 0, &metrics)
	}
	return metrics
}

func measureNode(node map[string]any, depth int, metrics *DocumentMetrics) {
	metrics.NodeCount++
	if depth > metrics.MaxDepth {
		metrics.MaxDepth = depth
	}
	for _, child := range children(node) {
		measureNode(child, depth+1, metrics)
	}
}

func stripRuntimeCommentMarks(nodes []map[string]any) []map[string]any {
	result := make([]map[string]any, len(nodes))
	for index, node := range nodes {
		copyNode := make(map[string]any, len(node))
		isTextLeaf := node["text"] != nil
		for key, value := range node {
			if isTextLeaf && (key == "comment" || strings.HasPrefix(key, "comment_")) {
				continue
			}
			if key == "children" {
				if rawChildren, ok := value.([]any); ok {
					children := make([]map[string]any, 0, len(rawChildren))
					for _, rawChild := range rawChildren {
						if child, ok := rawChild.(map[string]any); ok {
							children = append(children, child)
						}
					}
					stripped := stripRuntimeCommentMarks(children)
					copiedChildren := make([]any, len(stripped))
					for childIndex, child := range stripped {
						copiedChildren[childIndex] = child
					}
					copyNode[key] = copiedChildren
					continue
				}
			}
			copyNode[key] = value
		}
		result[index] = copyNode
	}
	return result
}

// Parse decodes and validates a stored document as Validate does, its field
// caps included (interactive html size and count, card text, quiz bounds, widths),
// so a stored document breaking one does not decode. The document size limits
// (bytes, nodes, depth: DocumentMetrics.LimitError) gate writes only: a read
// that refused them would turn an over-limit material into a blank page.
// Inbound request bodies are bounded by the HTTP layer, not here.
//
// A stored note's figures are read as a room holds them (questions.Policy
// Live, Epo 2026-10-18): the projection keeps what a merge leaves that the
// repair keeps. ParseWrite checks an agent's blocks strictly.
func Parse(raw string) (Envelope, error) {
	return parse(raw, true)
}

// ParseWrite is Parse for a document a writer sends from outside a room (an
// agent's blocks): its figures strictly, as Validate checks them.
func ParseWrite(raw string) (Envelope, error) {
	return parse(raw, false)
}

func parse(raw string, live bool) (Envelope, error) {
	doc, err := decode(raw)
	if err != nil {
		return Envelope{}, err
	}
	if err := validate(doc, live); err != nil {
		return Envelope{}, err
	}
	return doc, nil
}

// decode reads one envelope without validating it.
func decode(raw string) (Envelope, error) {
	if len(raw) == 0 {
		return Envelope{}, fmt.Errorf("%w: document is empty", ErrInvalid)
	}
	dec := json.NewDecoder(strings.NewReader(raw))
	dec.UseNumber()
	var doc Envelope
	if err := dec.Decode(&doc); err != nil {
		return Envelope{}, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return Envelope{}, fmt.Errorf("%w: trailing JSON", ErrInvalid)
	}
	return doc, nil
}

// Validate checks a document a writer sends, its figures strictly.
func Validate(doc Envelope) error {
	return validate(doc, false)
}

// validate checks a document; live takes its note figures as a room holds
// them (questions.Policy Live).
func validate(doc Envelope, live bool) error {
	if doc.SchemaVersion != SchemaVersion {
		return fmt.Errorf("%w: unsupported schemaVersion %d", ErrInvalid, doc.SchemaVersion)
	}
	if len(doc.Value) == 0 {
		return fmt.Errorf("%w: value must be a non-empty array", ErrInvalid)
	}
	interactive, tableViews := 0, 0
	for i, node := range doc.Value {
		if err := validateNode(node, 0, live); err != nil {
			return fmt.Errorf("%w: value[%d]: %v", ErrInvalid, i, err)
		}
		switch node["type"] {
		case HTMLEmbedType:
			interactive++
		case TableViewType:
			tableViews++
		}
	}
	// Two people inserting at once may pass a count's cap, up to twice it.
	if most := fieldlimits.Merged(HTMLEmbedMaxCount); interactive > most {
		return fmt.Errorf("%w: %d interactive blocks over %d", ErrInvalid, interactive, most)
	}
	if most := fieldlimits.Merged(embeds.TableViewMaxCount); tableViews > most {
		return fmt.Errorf("%w: %d table views over %d", ErrInvalid, tableViews, most)
	}
	var all []map[string]any
	var collect func(map[string]any)
	collect = func(node map[string]any) {
		if node["type"] == "quiz_question" {
			all = append(all, node["question"].(map[string]any))
		}
		for _, child := range children(node) {
			collect(child)
		}
	}
	for _, node := range doc.Value {
		collect(node)
	}
	if err := questions.QuizBounds(all); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	questionIDs, partIDs := map[string]bool{}, map[string]bool{}
	for _, q := range all {
		id := q["id"].(string)
		if questionIDs[id] {
			return fmt.Errorf("%w: duplicate question id", ErrInvalid)
		}
		questionIDs[id] = true
		for _, raw := range q["parts"].([]any) {
			id := raw.(map[string]any)["id"].(string)
			if partIDs[id] {
				return fmt.Errorf("%w: duplicate part id", ErrInvalid)
			}
			partIDs[id] = true
		}
	}

	return nil
}

// ValidateKind ensures artifact rows contain their canonical custom element:
// a whole document a writer sends through the content API (create, update).
// A note takes its figures as a room holds them (Epo 2026-10-18); agent
// block writes check theirs with ParseWrite.
func ValidateKind(raw, kind string) error {
	doc, err := parse(raw, kind == "note")
	if err != nil {
		return err
	}
	return validateKind(doc.Value, kind)
}

func validateKind(nodes []map[string]any, kind string) error {
	if err := validateTopLevelBlockIDs(nodes); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	material, ok := materialKinds[kind]
	if !ok {
		return fmt.Errorf("%w: unknown material kind %q", ErrInvalid, kind)
	}
	// Every element is one the embed catalog lists, in a material kind it
	// lists for it: study blocks live in their own rows, so a note holds a quiz
	// or a set only through a material_ref, and only a note holds a reference.
	var misplaced error
	var walk func(map[string]any)
	walk = func(node map[string]any) {
		typ, _ := node["type"].(string)
		if element, known := elements[typ]; misplaced == nil && typ != "" {
			if !known {
				misplaced = fmt.Errorf("%w: unknown element type %q", ErrInvalid, typ)
			} else if !slices.Contains(element.Materials, kind) {
				misplaced = fmt.Errorf("%w: a %s cannot hold a %s block", ErrInvalid, kind, typ)
			}
		}
		for _, child := range children(node) {
			walk(child)
		}
	}
	for _, node := range nodes {
		walk(node)
	}
	if misplaced != nil {
		return misplaced
	}
	if material.Requires != "" && find(nodes, material.Requires) == nil {
		return fmt.Errorf("%w: %s element is required", ErrInvalid, kind)
	}
	return nil
}

// elements and materialKinds are the embed catalog by name: an element type
// it does not list is refused (Epo 2026-10-13).
var (
	elements = func() map[string]embeds.Element {
		out := map[string]embeds.Element{}
		for _, e := range embeds.Elements() {
			out[e.Type] = e
		}
		return out
	}()
	materialKinds = func() map[string]embeds.MaterialKind {
		out := map[string]embeds.MaterialKind{}
		for _, k := range embeds.MaterialKinds() {
			out[k.Kind] = k
		}
		return out
	}()
)

// RefType is the void node a note stores for an embedded quiz or flashcard
// set. The referenced material row holds the content.
const RefType = "material_ref"

// refKinds are the item material kinds a note embeds.
var refKinds = func() map[string]bool {
	out := map[string]bool{}
	for _, k := range embeds.MaterialKinds() {
		if k.Item {
			out[k.Kind] = true
		}
	}
	return out
}()

// MaterialRef is one top-level reference node of a note.
type MaterialRef struct {
	ID         string
	MaterialID string
	Kind       string
}

func validateMaterialRef(node map[string]any) error {
	if err := requireID(node); err != nil {
		return err
	}
	// A stored reference names its row: a fence imported as markdown is
	// resolved first (ResolvePendingRefs), and its fence body, which holds the
	// answer keys, never reaches a document (the catalog forbids "pending").
	if materialID, _ := node["materialId"].(string); strings.TrimSpace(materialID) == "" {
		return errors.New("materialId is required")
	}
	kind, ok := node["refKind"].(string)
	if !ok || !refKinds[kind] {
		return errors.New("refKind must be quiz or flashcards")
	}
	values := node["children"].([]any)
	if len(values) != 1 {
		return errors.New("material reference carries one empty text leaf")
	}
	leaf, _ := values[0].(map[string]any)
	if text, _ := leaf["text"].(string); text != "" {
		return errors.New("material reference carries one empty text leaf")
	}
	return nil
}

// MaterialRefNode builds the reference block a note stores for an embedded
// material.
func MaterialRefNode(materialID, kind string) map[string]any {
	return map[string]any{
		"type":       RefType,
		"id":         newID("block"),
		"materialId": materialID,
		"refKind":    kind,
		"children":   []any{textLeaf("")},
	}
}

// ExtractMaterialRefs lists the note's embedded material references in
// document order.
func ExtractMaterialRefs(raw string) ([]MaterialRef, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	return materialRefs(doc.Value), nil
}

func materialRefs(nodes []map[string]any) []MaterialRef {
	refs := []MaterialRef{}
	for _, node := range nodes {
		if node["type"] != RefType {
			continue
		}
		materialID, _ := node["materialId"].(string)
		if materialID == "" {
			continue // pending, no row yet
		}
		id, _ := node["id"].(string)
		kind, _ := node["refKind"].(string)
		refs = append(refs, MaterialRef{ID: id, MaterialID: materialID, Kind: kind})
	}
	return refs
}

// RewriteMaterialRefIDs points every reference at its mapped id, for clones,
// and drops a reference whose material was not copied (trashed or foreign),
// so a copy never points at the source's rows. A pending reference (no row
// yet) is kept.
func RewriteMaterialRefIDs(raw string, ids map[string]string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	kept := make([]map[string]any, 0, len(doc.Value))
	for _, node := range doc.Value {
		if materialID, _ := node["materialId"].(string); node["type"] == RefType && materialID != "" {
			if ids[materialID] == "" {
				continue
			}
			node["materialId"] = ids[materialID]
		}
		kept = append(kept, node)
	}
	if len(kept) == 0 {
		kept = Empty().Value
	}
	doc.Value = kept
	return Marshal(doc)
}

// NoteFilmFileIDs returns the files a note's top-level film blocks link.
func NoteFilmFileIDs(raw string) ([]string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, node := range doc.Value {
		if fileID, _ := node["fileId"].(string); node["type"] == FilmType {
			ids = append(ids, fileID)
		}
	}
	return ids, nil
}

// questionFilms passes each film of a question's content to visit (only
// content: answers and drawing boards have no film links), keeping it linked
// to the id visit answers and dropping it on "".
func questionFilms(q map[string]any, visit func(fileID string) string) {
	walk := func(section map[string]any, key string) {
		blocks, _ := section[key].([]any)
		kept := slices.DeleteFunc(blocks, func(raw any) bool {
			b, _ := raw.(map[string]any)
			if b["type"] != "film" {
				return false
			}
			id, _ := b["fileId"].(string)
			if id = visit(id); id == "" {
				return true
			}
			b["fileId"] = id
			return false
		})
		if len(kept) != len(blocks) {
			section[key] = kept
		}
	}
	walk(q, "stem")
	for _, key := range []string{"groups", "parts"} {
		sections, _ := q[key].([]any)
		for _, raw := range sections {
			section, _ := raw.(map[string]any)
			walk(section, "blocks")
		}
	}
}

// linkQuestionFilms points each film of q's content at link's answer, dropping
// it on "". It is false when that emptied a part, as questions.RewriteAssetIDs
// is for images: the question can no longer be stored.
func linkQuestionFilms(q map[string]any, link func(fileID string) string) bool {
	blocks := func(raw any) int {
		part, _ := raw.(map[string]any)
		held, _ := part["blocks"].([]any)
		return len(held)
	}
	parts, _ := q["parts"].([]any)
	had := make([]int, len(parts))
	for i, part := range parts {
		had[i] = blocks(part)
	}
	questionFilms(q, link)
	for i, part := range parts {
		if had[i] > 0 && blocks(part) == 0 {
			return false
		}
	}
	return true
}

// eachFilm passes every film a note, set or quiz document links to visit: a
// top-level film block, a quiz's question content, a card face. A film stays,
// linked to the id visit answers, or goes on "", with its question when a part
// held nothing else; a card keeps its text. It answers the nodes kept and
// whether it met any film.
func eachFilm(nodes []map[string]any, link func(fileID string) string) ([]map[string]any, bool) {
	kept := make([]map[string]any, 0, len(nodes))
	met := false
	visit := func(fileID string) string {
		met = true
		return link(fileID)
	}
	for _, node := range nodes {
		if node["type"] == FilmType {
			fileID, _ := node["fileId"].(string)
			if fileID = visit(fileID); fileID == "" {
				continue
			}
			node["fileId"] = fileID
		}
		if node["type"] == "quiz" {
			rows, _ := node["children"].([]any)
			rows = slices.DeleteFunc(rows, func(raw any) bool {
				row, _ := raw.(map[string]any)
				q, _ := row["question"].(map[string]any)
				return !linkQuestionFilms(q, visit)
			})
			if len(rows) == 0 {
				rows = []any{textLeaf("")}
			}
			node["children"] = rows
		}
		if node["type"] == "flashcards" {
			for _, card := range children(node) {
				for _, key := range cardFilmKeys {
					if film := cardFilm(card, key); film != nil {
						if linked := visit(film.FileID); linked != "" {
							card[key] = map[string]any{"fileId": linked}
						} else {
							delete(card, key)
						}
					}
				}
			}
		}
		kept = append(kept, node)
	}
	return kept, met
}

// FilmFileIDs lists, once each in document order, the film files a note, set
// or quiz document links (eachFilm's places).
func FilmFileIDs(raw string) ([]string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	var ids []string
	eachFilm(doc.Value, func(id string) string {
		if id != "" && !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
		return id
	})
	return ids, nil
}

// RewriteFilmFileIDs points every linked film at its file's copy, for clones,
// and drops a film ids does not map (not copied: trashed, unreadable, in
// another workspace), as RewriteMaterialRefIDs drops a reference; a question
// whose part held nothing else goes with it, as RewriteClonedEditorAssetIDs
// drops one, and a card keeps its text.
func RewriteFilmFileIDs(raw string, ids map[string]string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	kept, changed := eachFilm(doc.Value, func(id string) string { return ids[id] })
	if !changed {
		return raw, nil
	}
	if len(kept) == 0 {
		kept = Empty().Value
	}
	doc.Value = kept
	return Marshal(doc)
}

// PlainMentions turns every mention of a user live does not keep into the
// plain text "@Name", for a copy whose readers that user is not among.
func PlainMentions(raw string, live func(userID string) bool) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	var walk func(node map[string]any)
	walk = func(node map[string]any) {
		rawChildren, _ := node["children"].([]any)
		for i, rawChild := range rawChildren {
			child, ok := rawChild.(map[string]any)
			if !ok {
				continue
			}
			if child["type"] == "mention" {
				if userID, _ := child["key"].(string); !live(userID) {
					name, _ := child["value"].(string)
					rawChildren[i] = textLeaf("@" + name)
				}
				continue
			}
			walk(child)
		}
	}
	for _, node := range doc.Value {
		walk(node)
	}
	return Marshal(doc)
}

// ResolvePendingRefs points the document's pending references, in order, at
// the rows created for them and drops their fence bodies. References are
// top-level blocks, as everywhere else; a count that does not match ids (a
// fence nested in another block) is refused.
func ResolvePendingRefs(raw string, ids []string) (string, error) {
	doc, err := decode(raw)
	if err != nil {
		return "", err
	}
	var pending []map[string]any
	for _, node := range doc.Value {
		if body, _ := node["pending"].(string); node["type"] == RefType && body != "" {
			pending = append(pending, node)
		}
	}
	if len(pending) != len(ids) {
		return "", fmt.Errorf("%w: quiz and flashcards blocks must be top-level blocks", ErrInvalid)
	}
	for i, node := range pending {
		node["materialId"] = ids[i]
		delete(node, "pending")
	}
	return Marshal(doc)
}

func validateNode(node map[string]any, depth int, live bool) error {
	if depth > depthCeiling {
		return errors.New("document nesting is too deep to decode")
	}
	for key := range node {
		if key == "suggestion" || strings.HasPrefix(key, "suggestion_") {
			return fmt.Errorf("obsolete suggestion property %q is not allowed", key)
		}
	}
	if text, ok := node["text"]; ok {
		if _, ok := text.(string); !ok {
			return errors.New("text leaf must contain a string")
		}
		if _, hasChildren := node["children"]; hasChildren {
			return errors.New("text leaf cannot contain children")
		}
		for _, key := range styleMarks {
			if err := validateStyleValue(node, key); err != nil {
				return err
			}
		}
		return nil
	}
	typ, ok := node["type"].(string)
	if !ok || strings.TrimSpace(typ) == "" {
		return errors.New("element type is required")
	}
	children, ok := node["children"].([]any)
	if !ok || len(children) == 0 {
		return errors.New("element children must be a non-empty array")
	}
	for i, child := range children {
		m, ok := child.(map[string]any)
		if !ok {
			return fmt.Errorf("children[%d] must be an object", i)
		}
		if err := validateNode(m, depth+1, live); err != nil {
			return fmt.Errorf("children[%d]: %w", i, err)
		}
	}
	if !hasTextDescendant(node) {
		return errors.New("element must contain a text descendant")
	}
	// Any block's indent (lists, indented paragraphs) is a number that stops
	// at the catalog's ListIndentMax (Epo 2026-10-18); Plate draws it as a
	// class and a margin.
	if raw := node["indent"]; raw != nil {
		indent, ok := number(raw)
		if !ok {
			return errors.New("indent must be a number")
		}
		if indent > embeds.ListIndentMax {
			return fmt.Errorf("indent is over %d levels", embeds.ListIndentMax)
		}
	}
	if err := validateStyleValue(node, "listStyleType"); err != nil {
		return err
	}
	element, known := elements[typ]
	if !known {
		// A stored document holding a type the catalog does not list stays
		// readable; every write refuses it (validateKind, Epo 2026-10-13).
		return nil
	}
	if err := validateElement(node, typ, depth, children, live); err != nil {
		return err
	}
	return validateCatalogKeys(node, element, depth)
}

// validateCatalogKeys applies the key rules the embed catalog gives every
// element, after its own checks: top-level placement, required keys, keys it
// never carries (null counts as absent), its closed field set, and a void
// element's one empty text leaf (marks allowed: a mention is a markable void;
// Epo 2026-10-18).
func validateCatalogKeys(node map[string]any, e embeds.Element, depth int) error {
	if e.TopLevel && depth != 0 {
		return fmt.Errorf("%s must be a top-level block", e.Type)
	}
	for _, key := range e.Required {
		if node[key] == nil {
			return fmt.Errorf("%s requires %s", e.Type, key)
		}
	}
	for _, key := range e.Forbidden {
		if node[key] != nil {
			return fmt.Errorf("%s cannot carry %s", e.Type, key)
		}
	}
	if e.Fields != nil {
		for key := range node {
			if !slices.Contains(e.Fields, key) {
				return fmt.Errorf("unexpected %s field %s", e.Type, key)
			}
		}
	}
	if e.Void {
		children, _ := node["children"].([]any)
		var leaf map[string]any
		if len(children) == 1 {
			leaf, _ = children[0].(map[string]any)
		}
		if text, isText := leaf["text"].(string); !isText || text != "" {
			return fmt.Errorf("%s holds one empty text leaf", e.Type)
		}
	}
	return nil
}

// validateElement checks one element's own values.
func validateElement(node map[string]any, typ string, depth int, children []any, live bool) error {
	switch typ {
	case "quiz":
		return validateQuiz(node)
	case "quiz_question":
		return validateQuizQuestion(node)
	case "chart", "plot", "graph":
		if depth != 0 {
			return errors.New("chart, plot and graph embeds must be top-level blocks")
		}
		if err := requireID(node); err != nil {
			return err
		}
		leaf := children[0].(map[string]any)
		if len(children) != 1 || len(leaf) != 1 || leaf["text"] != "" {
			return errors.New("chart, plot and graph embeds require one empty text leaf")
		}
		block, ok := node["block"].(map[string]any)
		if !ok || block["type"] != typ {
			return errors.New("embed block type must match node type")
		}
		for key := range node {
			if key != "type" && key != "id" && key != "block" && key != "children" && key != "width" {
				return fmt.Errorf("unexpected embed field %s", key)
			}
		}
		if err := validateMediaWidth(node); err != nil {
			return err
		}
		return questions.ValidateBlock(block, questions.Policy{Live: live})
	case HTMLEmbedType:
		return validateHTMLEmbed(node, depth)
	case TableViewType:
		return validateTableView(node)

	case "flashcard_front", "flashcard_back", "mermaid_caption":
		return validateTextElement(node)
	case "flashcards":
		return validateFlashcards(node)
	case "flashcard":
		return validateFlashcard(node)
	case "mermaid":
		return validateDiagram(node)
	case "video":
		return validateYouTube(node)
	case "img":
		if err := validateMedia(node, typ); err != nil {
			return err
		}
		return validateMediaWidth(node)
	case "audio":
		return validateMedia(node, typ)
	case "column":
		return validateColumnWidth(node)
	case "table":
		return validateTableSizes(node)
	case RefType:
		return validateMaterialRef(node)
	case FilmType:
		if fileID, _ := node["fileId"].(string); strings.TrimSpace(fileID) == "" {
			return errors.New("fileId is required")
		}
		for _, key := range []string{"transparent", "hideControls"} {
			if value, ok := node[key]; ok {
				if _, ok := value.(bool); !ok {
					return fmt.Errorf("%s must be a boolean", key)
				}
			}
		}
		return validateMediaWidth(node)
	}
	return nil
}

func validateHTMLEmbed(node map[string]any, depth int) error {
	if depth != 0 {
		return errors.New("interactive blocks must be top-level blocks")
	}
	if err := requireID(node); err != nil {
		return err
	}
	values := node["children"].([]any)
	leaf, _ := values[0].(map[string]any)
	if len(values) != 1 || len(leaf) != 1 || leaf["text"] != "" {
		return errors.New("interactive blocks require one empty text leaf")
	}
	html, ok := node["html"].(string)
	if !ok {
		return errors.New("interactive html must be a string")
	}
	if len(html) > HTMLEmbedMaxBytes {
		return fmt.Errorf("interactive html is %d bytes, over %d", len(html), HTMLEmbedMaxBytes)
	}
	if caption, ok := node["caption"]; ok {
		text, ok := caption.(string)
		if !ok {
			return errors.New("interactive caption must be a string")
		}
		if utf8.RuneCountInString(text) > embeds.BlockCaptionMax {
			return fmt.Errorf("interactive caption is over %d characters", embeds.BlockCaptionMax)
		}
	}
	for key := range node {
		if key != "type" && key != "id" && key != "html" && key != "caption" && key != "children" {
			return fmt.Errorf("unexpected interactive field %s", key)
		}
	}
	return nil
}

func validateYouTube(node map[string]any) error {
	if node["provider"] != "youtube" {
		return errors.New("video provider must be youtube")
	}
	videoID, ok := node["videoId"].(string)
	if !ok || !youtubeVideoID.MatchString(videoID) {
		return errors.New("videoId must be a valid YouTube video ID")
	}
	for _, key := range []string{"assetId", "url", "src"} {
		if node[key] != nil {
			return fmt.Errorf("YouTube video cannot contain %s", key)
		}
	}
	return validateMediaWidth(node)
}

// validateMedia: an image, audio or file block names its editor asset and
// carries no URL (human/frontend/plate-editor.md 2026-10-10), as the browser
// and the collaboration server refuse otherwise.
func validateMedia(node map[string]any, typ string) error {
	if assetID, _ := node["assetId"].(string); assetID == "" {
		return fmt.Errorf("%s requires an assetId", typ)
	}
	for _, key := range []string{"url", "src"} {
		if node[key] != nil {
			return fmt.Errorf("%s cannot contain %s", typ, key)
		}
	}
	return nil
}

func validateMediaWidth(node map[string]any) error {
	raw, ok := node["width"]
	if !ok {
		return nil
	}
	if width, ok := raw.(string); ok && mediaWidth.MatchString(width) {
		return nil
	}
	return errors.New("width must be a whole percentage from 20 to 100")
}

func validateColumnWidth(node map[string]any) error {
	raw, ok := node["width"]
	if !ok {
		return nil
	}
	if width, ok := raw.(string); ok && columnWidth.MatchString(width) {
		return nil
	}
	return errors.New("column width must be a percentage above 0 and at most 100")
}

// validateTableSizes: a table's column sizes and left margin are what Plate's
// table resizing writes, px as finite numbers of 0 or more; a column size may
// be empty (null). Mirrors isTableSize in the browser's document check.
func validateTableSizes(node map[string]any) error {
	if raw, ok := node["colSizes"]; ok {
		sizes, ok := raw.([]any)
		if !ok {
			return errors.New("table colSizes must be a list of sizes")
		}
		for _, size := range sizes {
			if size != nil && !tableSize(size) {
				return errors.New("table colSizes must be a list of sizes")
			}
		}
	}
	if raw, ok := node["marginLeft"]; ok && !tableSize(raw) {
		return errors.New("table marginLeft must be a size")
	}
	return nil
}

func tableSize(value any) bool {
	size, ok := number(value)
	return ok && !math.IsInf(size, 0) && !math.IsNaN(size) && size >= 0
}

// styleMarks are the text marks Plate draws straight into a style.
var styleMarks = []string{"color", "backgroundColor", "fontSize", "fontFamily"}

// validateStyleValue: a text mark's or a list's style value is a string with
// no ";" and no control character (Epo Q380), as it goes into a style as
// written; any other value a browser writes stays accepted. Mirrors
// isStyleValue in the browser's document check.
func validateStyleValue(node map[string]any, key string) error {
	raw := node[key]
	if raw == nil {
		return nil
	}
	if value, ok := raw.(string); ok && !strings.ContainsFunc(value, styleBreak) {
		return nil
	}
	return fmt.Errorf("%s may hold no semicolon or control character", key)
}

func styleBreak(r rune) bool {
	return r == ';' || r < 0x20 || r == 0x7f
}

func validateQuiz(node map[string]any) error {
	if err := rejectOpaque(node); err != nil {
		return err
	}
	if err := requireID(node); err != nil {
		return err
	}
	children := node["children"].([]any)
	if node["timeLimitMin"] != nil {
		return errors.New("quiz time limits are no longer supported")
	}
	if len(children) == 1 {
		child := children[0].(map[string]any)
		if len(child) == 1 && child["text"] == "" {
			return nil
		}
	}
	ids := map[string]bool{}
	for i, value := range children {
		q := value.(map[string]any)
		if q["type"] != "quiz_question" {
			return fmt.Errorf("children[%d] must be a quiz_question", i)
		}
		id := q["id"].(string)
		if ids[id] {
			return fmt.Errorf("duplicate question id %q", id)
		}
		ids[id] = true
	}

	return nil
}

func validateQuizQuestion(node map[string]any) error {
	if err := rejectOpaque(node); err != nil {
		return err
	}
	if err := requireID(node); err != nil {
		return err
	}
	q, ok := node["question"].(map[string]any)
	if !ok {
		return errors.New("quiz_question requires question")
	}
	if err := questions.Validate(q, questions.Policy{}); err != nil {
		return err
	}
	if node["id"] != q["id"] {
		return errors.New("question id must match wrapper id")
	}
	for _, key := range []string{"questionType", "level", "points", "rubrics", "pairs", "acceptedAnswers", "hints", "correctOptionIds", "correctBoolean"} {
		if node[key] != nil {
			return fmt.Errorf("obsolete quiz property %s", key)
		}
	}
	children := node["children"].([]any)
	if len(children) != 1 {
		return errors.New("quiz_question requires one void text child")
	}
	child := children[0].(map[string]any)
	if len(child) != 1 || child["text"] != "" {
		return errors.New("quiz_question requires one void text child")
	}
	return nil
}

func validateFlashcards(node map[string]any) error {
	if err := rejectOpaque(node); err != nil {
		return err
	}
	if err := requireID(node); err != nil {
		return err
	}
	cards := node["children"].([]any)
	// Two people adding cards at once may pass the cap, up to twice it.
	if err := cardCountWithin(len(cards), fieldlimits.Merged(fieldlimits.CardCount)); err != nil {
		return err
	}
	ids := map[string]bool{}
	for i, value := range cards {
		card := value.(map[string]any)
		if card["type"] != "flashcard" {
			return fmt.Errorf("children[%d] must be a flashcard", i)
		}
		id := card["id"].(string)
		if ids[id] {
			return fmt.Errorf("duplicate card id %q", id)
		}
		ids[id] = true
	}
	return nil
}

func validateFlashcard(node map[string]any) error {
	if err := rejectOpaque(node); err != nil {
		return err
	}
	if err := requireID(node); err != nil {
		return err
	}
	children := node["children"].([]any)
	if len(children) != 2 {
		return errors.New("flashcard requires front and back children")
	}
	if children[0].(map[string]any)["type"] != "flashcard_front" ||
		children[1].(map[string]any)["type"] != "flashcard_back" {
		return errors.New("flashcard children must be front then back")
	}
	front, back := nodeText(children[0].(map[string]any)), nodeText(children[1].(map[string]any))
	if err := ValidateHeldCardText(front, back); err != nil {
		return err
	}
	// Each face holds at most one visual: a picture or a film.
	for _, face := range [][2]string{{"image", "film"}, {"backImage", "backFilm"}} {
		if node[face[0]] != nil && node[face[1]] != nil {
			return fmt.Errorf("a flashcard face holds %s or %s, not both", face[0], face[1])
		}
		if err := cardVisual(node, face[0], "assetId"); err != nil {
			return err
		}
		if err := cardVisual(node, face[1], "fileId"); err != nil {
			return err
		}
	}
	return nil
}

// cardVisual checks a card face's visual slot, when present, is exactly
// {idKey: id} with a non-empty id of at most 128 characters.
func cardVisual(node map[string]any, key, idKey string) error {
	raw, ok := node[key]
	if !ok {
		return nil
	}
	visual, ok := raw.(map[string]any)
	id, _ := visual[idKey].(string)
	if !ok || len(visual) != 1 || strings.TrimSpace(id) == "" || len(id) > 128 {
		return fmt.Errorf("flashcard %s must be {%s}", key, idKey)
	}
	return nil
}

func validateDiagram(node map[string]any) error {
	if err := rejectOpaque(node); err != nil {
		return err
	}
	if err := requireID(node); err != nil {
		return err
	}
	source, ok := node["source"].(string)
	if !ok {
		return errors.New("source must be a string")
	}
	// UTF-16 units, as the browser counts it (Epo 2026-10-22), up to twice
	// the cap two people typing at once may pass (Epo 2026-11-22).
	if most := fieldlimits.Merged(embeds.MermaidSourceMax); utf16Len(source) > most {
		return fmt.Errorf("diagram source is over %d characters", most)
	}
	children := node["children"].([]any)
	if len(children) != 1 || children[0].(map[string]any)["type"] != "mermaid_caption" {
		return errors.New("diagram requires one mermaid_caption child")
	}
	return validateMediaWidth(node)
}

func validateTextElement(node map[string]any) error {
	for i, value := range node["children"].([]any) {
		if _, ok := value.(map[string]any)["text"].(string); !ok {
			return fmt.Errorf("children[%d] must be a text leaf", i)
		}
	}
	return nil
}

func rejectOpaque(node map[string]any) error {
	for _, key := range []string{"questions", "cards", "code"} {
		if node[key] != nil {
			return fmt.Errorf("opaque %s property is not canonical", key)
		}
	}
	return nil
}

func requireID(node map[string]any) error {
	id, ok := node["id"].(string)
	if !ok || strings.TrimSpace(id) == "" {
		return errors.New("id is required")
	}
	return nil
}

func number(value any) (float64, bool) {
	switch v := value.(type) {
	case json.Number:
		f, err := v.Float64()
		return f, err == nil
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	default:
		return 0, false
	}
}

func integer(value any) (int64, bool) {
	switch value := value.(type) {
	case json.Number:
		n, err := value.Int64()
		return n, err == nil
	case float64:
		n := int64(value)
		return n, float64(n) == value
	case int:
		return int64(value), true
	case int64:
		return value, true
	default:
		return 0, false
	}
}

func QuizDocument(questions json.RawMessage, timeLimit *int) (string, error) {
	values, err := decodeArray(questions)
	if err != nil {
		return "", err
	}
	children := make([]any, len(values))
	for i, value := range values {
		question, ok := value.(map[string]any)
		if !ok {
			return "", fmt.Errorf("%w: questions[%d] must be an object", ErrInvalid, i)
		}
		children[i], err = quizQuestionNode(question)
		if err != nil {
			// The check names the question or its part by id; one with no
			// id goes by its place.
			if id, _ := question["id"].(string); id != "" {
				return "", fmt.Errorf("%w: %v", ErrInvalid, err)
			}
			return "", fmt.Errorf("%w: questions[%d]: %v", ErrInvalid, i, err)
		}
	}
	if len(children) == 0 {
		children = []any{textLeaf("")}
	}
	node := map[string]any{
		"type":     "quiz",
		"id":       newID("quiz"),
		"children": children,
	}

	return Marshal(artifactDocument(node))
}

func quizQuestionNode(question map[string]any) (map[string]any, error) {
	return quizQuestionNodeWith(question, questions.Policy{})
}

func quizQuestionNodeWith(question map[string]any, policy questions.Policy) (map[string]any, error) {
	if err := questions.Validate(question, policy); err != nil {
		return nil, err
	}
	return quizNodeOf(question), nil
}

// CheckWritten holds a document a server writer makes new (an agent's
// material, a generated or extracted quiz, the starter) to the caps an editor
// stops at (Epo 2026-11-22, "Yes, A everywhere"): a stored document takes up
// to twice a count or text two people's edits at once may pass (Validate),
// and a new one has no merge to keep. The collaboration server holds a
// writer's edit of a stored document the same way, against what it held
// (`check_written`). raw passed Parse or ParseWrite.
func CheckWritten(raw string) error {
	doc, err := decode(raw)
	if err != nil {
		return err
	}
	if err := checkWritten(doc.Value); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	return nil
}

func checkWritten(value []map[string]any) error {
	interactive, tableViews := 0, 0
	var quiz []map[string]any
	over := func(count, cap int, what string) error {
		if count > cap {
			return fmt.Errorf("%d %s over %d", count, what, cap)
		}
		return nil
	}
	var walk func(node map[string]any) error
	walk = func(node map[string]any) error {
		block, _ := node["block"].(map[string]any)
		length := func(key string) int {
			list, _ := block[key].([]any)
			return len(list)
		}
		switch node["type"] {
		case HTMLEmbedType:
			interactive++
		case TableViewType:
			tableViews++
			for _, list := range []struct {
				key  string
				cap  int
				what string
			}{
				{"columns", embeds.TableViewColumnsMax, "table view columns"},
				{"rows", embeds.TableViewRowsMax, "table view rows"},
				{"views", embeds.TableViewViewsMax, "views in a table view"},
			} {
				if err := over(length(list.key), list.cap, list.what); err != nil {
					return err
				}
			}
			columns, _ := block["columns"].([]any)
			for _, raw := range columns {
				column, _ := raw.(map[string]any)
				options, _ := column["options"].([]any)
				if err := over(len(options), embeds.TableViewOptionsMax, "column options"); err != nil {
					return err
				}
			}
		case "mermaid":
			source, _ := node["source"].(string)
			if err := over(utf16Len(source), embeds.MermaidSourceMax, "diagram source characters"); err != nil {
				return err
			}
		case "chart", "plot", "graph":
			if err := questions.ValidateBlock(block, questions.Policy{Written: true}); err != nil {
				return err
			}
		case "quiz_question":
			question, _ := node["question"].(map[string]any)
			if err := questions.Validate(question, questions.Policy{Written: true}); err != nil {
				return err
			}
			quiz = append(quiz, question)
		case "flashcard":
			faces := children(node)
			if len(faces) == 2 {
				if err := ValidateCardText(nodeText(faces[0]), nodeText(faces[1])); err != nil {
					return err
				}
			}
		}
		for _, child := range children(node) {
			if err := walk(child); err != nil {
				return err
			}
		}
		return nil
	}
	for _, node := range value {
		if err := walk(node); err != nil {
			return err
		}
	}
	if err := over(interactive, HTMLEmbedMaxCount, "interactive blocks"); err != nil {
		return err
	}
	if err := over(tableViews, embeds.TableViewMaxCount, "table views"); err != nil {
		return err
	}
	return questions.QuizCaps(quiz)
}

func quizNodeOf(question map[string]any) map[string]any {
	return map[string]any{"type": "quiz_question", "id": question["id"], "question": question, "children": []any{textLeaf("")}}
}

// IncompleteQuestion is a question QuizDocument refuses, as the node a quiz room's
// insert_child takes, with the id of the question before it ("" for the first).
type IncompleteQuestion struct {
	After string
	Node  map[string]any
}

// SplitIncomplete separates questions QuizDocument takes at the caps an editor
// stops at (CheckWritten) from those it refuses, for Make a quiz alone: a room holds a question with parts still to answer and
// projects only the complete ones (D4, Epo 2026-11-05).
func SplitIncomplete(raw json.RawMessage) (json.RawMessage, []IncompleteQuestion, error) {
	values, err := decodeArray(raw)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	complete := make([]any, 0, len(values))
	var incomplete []IncompleteQuestion
	after := ""
	for i, value := range values {
		question, ok := value.(map[string]any)
		if !ok {
			return nil, nil, fmt.Errorf("%w: questions[%d] must be an object", ErrInvalid, i)
		}
		id, _ := question["id"].(string)
		if strings.TrimSpace(id) == "" {
			return nil, nil, fmt.Errorf("%w: questions[%d].id is required", ErrInvalid, i)
		}
		if _, err := quizQuestionNodeWith(question, questions.Policy{Written: true}); err == nil {
			complete = append(complete, question)
		} else {
			incomplete = append(incomplete, IncompleteQuestion{After: after, Node: quizNodeOf(question)})
		}
		after = id
	}
	out, err := json.Marshal(complete)
	if err != nil {
		return nil, nil, err
	}
	return out, incomplete, nil
}

// FlashcardsDocument builds a new set from cards (an agent's or generated
// set, a note's fence, a new set): at most fieldlimits.CardCount of them.
func FlashcardsDocument(cards []Card) (string, error) {
	if err := cardCountWithin(len(cards), fieldlimits.CardCount); err != nil {
		return "", fmt.Errorf("%w: %v", ErrInvalid, err)
	}
	if len(cards) == 0 {
		cards = []Card{{ID: newID("card")}}
	}
	children := make([]any, len(cards))
	for i, card := range cards {
		if strings.TrimSpace(card.ID) == "" {
			return "", fmt.Errorf("%w: cards[%d].id is required", ErrInvalid, i)
		}
		children[i] = cardNode(card)
	}
	return Marshal(artifactDocument(map[string]any{
		"type":     "flashcards",
		"id":       newID("flashcards"),
		"children": children,
	}))
}

func MermaidDocument(source, caption string) (string, error) {
	return Marshal(artifactDocument(map[string]any{
		"type":   "mermaid",
		"id":     newID("mermaid"),
		"source": source,
		"children": []any{
			textElement("mermaid_caption", caption),
		},
	}))
}

func artifactDocument(node map[string]any) Envelope {
	return Envelope{SchemaVersion: SchemaVersion, Value: []map[string]any{node}}
}

func validateTopLevelBlockIDs(nodes []map[string]any) error {
	seen := make(map[string]bool, len(nodes))
	for index, node := range nodes {
		id, ok := node["id"].(string)
		id = strings.TrimSpace(id)
		if !ok || id == "" {
			return fmt.Errorf("value[%d].id is required", index)
		}
		if seen[id] {
			return fmt.Errorf("value[%d].id %q is duplicated", index, id)
		}
		seen[id] = true
	}
	return nil
}

// LearnerQuiz replaces every quiz question in doc with its answer-free
// questions.LearnerView, for readers who are viewing rather than editing. doc
// is changed in place and no longer validates as stored content. A question
// LearnerView cannot read fails it.
func LearnerQuiz(doc Envelope) error {
	var strip func(map[string]any) error
	strip = func(node map[string]any) error {
		if q, ok := node["question"].(map[string]any); ok && node["type"] == "quiz_question" {
			view, err := questions.LearnerView(q)
			if err != nil {
				return fmt.Errorf("%w: %v", ErrInvalid, err)
			}
			node["question"] = view
		}
		for _, child := range children(node) {
			if err := strip(child); err != nil {
				return err
			}
		}
		return nil
	}
	for _, node := range doc.Value {
		if err := strip(node); err != nil {
			return err
		}
	}
	return nil
}

func ExtractQuiz(raw string) (json.RawMessage, *int, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, nil, err
	}
	node := find(doc.Value, "quiz")
	if node == nil {
		return json.RawMessage("[]"), nil, nil
	}
	values := make([]any, 0, len(node["children"].([]any)))
	for _, value := range node["children"].([]any) {
		if q, ok := value.(map[string]any)["question"]; ok {
			values = append(values, q)
		}
	}
	b, err := json.Marshal(values)
	if err != nil {
		return nil, nil, err
	}
	return b, nil, nil
}

func ExtractFlashcards(raw string) ([]Card, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	node := find(doc.Value, "flashcards")
	if node == nil {
		return []Card{}, nil
	}
	values := node["children"].([]any)
	cards := make([]Card, len(values))
	for i, value := range values {
		card := value.(map[string]any)
		cards[i] = Card{
			ID:        card["id"].(string),
			Front:     nodeText(firstChild(card, "flashcard_front")),
			Back:      nodeText(firstChild(card, "flashcard_back")),
			Image:     cardImage(card, "image"),
			Film:      cardFilm(card, "film"),
			BackImage: cardImage(card, "backImage"),
			BackFilm:  cardFilm(card, "backFilm"),
		}
	}
	return cards, nil
}

// NoteIsBlank holds when a note has nothing but empty text: no text in its
// text blocks (paragraphs, headings, lists, tables, callouts, columns) and no
// other element. A block that keeps its content in fields rather than text
// (a table view, a figure, an equation, a diagram, an embedded quiz or set,
// media, a mention) is content though it holds no text of its own.
func NoteIsBlank(raw string) (bool, error) {
	doc, err := Parse(raw)
	if err != nil {
		return false, err
	}
	return !slices.ContainsFunc(doc.Value, holdsContent), nil
}

// holdsContent holds for a text leaf with more than whitespace, for an element
// the catalog does not read as text, and for a text element holding either.
func holdsContent(node map[string]any) bool {
	if text, ok := node["text"].(string); ok {
		return strings.TrimSpace(text) != ""
	}
	if typ, _ := node["type"].(string); elements[typ].Index != embeds.IndexText {
		return true
	}
	return slices.ContainsFunc(children(node), holdsContent)
}

func ExtractMermaidSource(raw string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	node := find(doc.Value, "mermaid")
	if node == nil {
		return "", fmt.Errorf("%w: mermaid element is required", ErrInvalid)
	}
	source, _ := node["source"].(string)
	return source, nil
}

func IncomingMermaidSource(content string) string {
	if source, err := ExtractMermaidSource(content); err == nil {
		return source
	}
	return fenced(content, "mermaid")
}

// RewriteFlashcardIDs re-keys cards in place, preserving all rich-text leaves
// and marks. idMap makes the mapping stable across cloned revision history.
func RewriteFlashcardIDs(raw string, idMap map[string]string, mint func() string) (string, []string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", nil, err
	}
	node := find(doc.Value, "flashcards")
	if node == nil {
		return "", nil, fmt.Errorf("%w: flashcards element is required", ErrInvalid)
	}
	if idMap == nil {
		idMap = map[string]string{}
	}
	ids := make([]string, 0, len(node["children"].([]any)))
	seen := map[string]bool{}
	for _, value := range node["children"].([]any) {
		card := value.(map[string]any)
		oldID := card["id"].(string)
		newID := idMap[oldID]
		if newID == "" {
			newID = mint()
			if strings.TrimSpace(newID) == "" {
				return "", nil, errors.New("mint returned an empty card id")
			}
			idMap[oldID] = newID
		}
		if seen[newID] {
			return "", nil, fmt.Errorf("duplicate rewritten card id %q", newID)
		}
		seen[newID] = true
		card["id"] = newID
		ids = append(ids, newID)
	}
	result, err := Marshal(doc)
	return result, ids, err
}

// EditorAssetIDs returns the distinct editor assets referenced anywhere in a
// Plate document. Cloning uses this to copy only media that the retained
// current content or revision history can actually render.
func EditorAssetIDs(raw string) ([]string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	return doc.EditorAssetIDs(), nil
}

// EditorAssetIDs is EditorAssetIDs for a parsed document.
func (e Envelope) EditorAssetIDs() []string {
	return editorAssetIDs(e.Value)
}

func editorAssetIDs(nodes []map[string]any) []string {
	seen := map[string]struct{}{}
	var collect func(map[string]any)
	collect = func(node map[string]any) {
		if assetID, ok := node["assetId"].(string); ok && assetID != "" {
			seen[assetID] = struct{}{}
		}
		if q, ok := node["question"].(map[string]any); ok && node["type"] == "quiz_question" {
			for _, assetID := range questions.AssetIDs(q) {
				seen[assetID] = struct{}{}
			}
		}
		if node["type"] == "flashcard" {
			for _, key := range cardPictureKeys {
				if image := cardImage(node, key); image != nil {
					seen[image.AssetID] = struct{}{}
				}
			}
		}
		// A canvas's images (the catalog's images[].assetId).
		if node["type"] == CanvasBoardType {
			if images, ok := node["images"].([]any); ok {
				for _, image := range images {
					if m, ok := image.(map[string]any); ok {
						if id, ok := m["assetId"].(string); ok && id != "" {
							seen[id] = struct{}{}
						}
					}
				}
			}
		}
		for _, child := range children(node) {
			collect(child)
		}
	}
	for _, node := range nodes {
		collect(node)
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	return ids
}

// CanvasPictureIDs returns the picture assets the drawn canvases of a
// document's quiz questions name (questions.QuestionPictures, Epo 2026-12-10,
// P8), which a save checks.
func CanvasPictureIDs(raw string) ([][]string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return nil, err
	}
	return canvasPictureIDs(doc.Value), nil
}

func canvasPictureIDs(nodes []map[string]any) [][]string {
	var ids [][]string
	var collect func(map[string]any)
	collect = func(node map[string]any) {
		if q, ok := node["question"].(map[string]any); ok && node["type"] == "quiz_question" {
			ids = append(ids, questions.QuestionPictures(q)...)
		}
		for _, child := range children(node) {
			collect(child)
		}
	}
	for _, node := range nodes {
		collect(node)
	}
	return ids
}

// RewriteClonedEditorAssetIDs rewrites references to ready editor assets and
// removes media nodes, quiz images and card images whose source asset was not
// copied (and a question whose part loses all content; a card keeps its text). A clone never carries pending or
// failed asset rows, so preserving those references would create a document
// that can never render successfully.
func RewriteClonedEditorAssetIDs(raw string, idMap map[string]string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	var rewrite func(map[string]any) (map[string]any, bool)
	rewrite = func(node map[string]any) (map[string]any, bool) {
		if q, ok := node["question"].(map[string]any); ok && node["type"] == "quiz_question" && !questions.RewriteAssetIDs(q, idMap) {
			return nil, false
		}
		if assetID, ok := node["assetId"].(string); ok {
			replacement := idMap[assetID]
			if replacement == "" {
				return nil, false
			}
			node["assetId"] = replacement
		}
		if node["type"] == "flashcard" {
			for _, key := range cardPictureKeys {
				if image := cardImage(node, key); image != nil {
					if replacement := idMap[image.AssetID]; replacement != "" {
						node[key] = map[string]any{"assetId": replacement}
					} else {
						delete(node, key)
					}
				}
			}
		}
		rawChildren, ok := node["children"].([]any)
		if !ok {
			return node, true
		}
		kept := make([]any, 0, len(rawChildren))
		for _, rawChild := range rawChildren {
			child, ok := rawChild.(map[string]any)
			if !ok {
				continue
			}
			if rewritten, keep := rewrite(child); keep {
				kept = append(kept, rewritten)
			}
		}
		if len(kept) == 0 {
			kept = []any{textLeaf("")}
		}
		node["children"] = kept
		return node, true
	}
	kept := make([]map[string]any, 0, len(doc.Value))
	for _, node := range doc.Value {
		if rewritten, keep := rewrite(node); keep {
			kept = append(kept, rewritten)
		}
	}
	if len(kept) == 0 {
		doc.Value = Empty().Value
	} else {
		doc.Value = kept
	}
	return Marshal(doc)
}

// RewriteQuestionTopics renames each quiz question's own topics (`topicIds`)
// through idMap, for a workspace clone whose topics get new ids; one idMap
// lacks is ignored where it counts, so it goes, and the list with it once
// empty.
func RewriteQuestionTopics(raw string, idMap map[string]string) (string, error) {
	doc, err := Parse(raw)
	if err != nil {
		return "", err
	}
	var rewrite func(map[string]any)
	rewrite = func(node map[string]any) {
		if q, ok := node["question"].(map[string]any); ok && node["type"] == "quiz_question" {
			if old, has := q["topicIds"].([]any); has {
				ids := []any{}
				for _, v := range old {
					if id, _ := v.(string); idMap[id] != "" {
						ids = append(ids, idMap[id])
					}
				}
				if len(ids) > 0 {
					q["topicIds"] = ids
				} else {
					delete(q, "topicIds")
				}
			}
		}
		for _, child := range children(node) {
			rewrite(child)
		}
	}
	for _, node := range doc.Value {
		rewrite(node)
	}
	return Marshal(doc)
}

func find(nodes []map[string]any, typ string) map[string]any {
	for _, node := range nodes {
		if node["type"] == typ {
			return node
		}
		for _, child := range children(node) {
			if found := find([]map[string]any{child}, typ); found != nil {
				return found
			}
		}
	}
	return nil
}

// FromLegacyMarkdown reads the content a create stores: a document, which must
// validate, or for a mindmap or diagram the mermaid markdown a generator still
// produces. Anything else is refused, so an invalid document is never stored
// as its own JSON text. Persisted diagram-like artifacts always use canonical
// mermaid source and an annotatable caption child.
func FromLegacyMarkdown(kind, content string) (string, error) {
	doc, err := decode(content)
	if err != nil {
		if kind == "mindmap" || kind == "diagram" {
			return MermaidDocument(fenced(content, "mermaid"), "")
		}
		return "", err
	}
	if err := validate(doc, true); err != nil {
		return "", err
	}
	return Marshal(doc)
}

func fenced(content, lang string) string {
	open := "```" + lang
	start := strings.Index(content, open)
	if start < 0 {
		return content
	}
	body := content[start+len(open):]
	body = strings.TrimPrefix(body, "\r\n")
	body = strings.TrimPrefix(body, "\n")
	if end := strings.Index(body, "```"); end >= 0 {
		body = body[:end]
	}
	return strings.TrimSpace(body)
}

func decodeArray(raw json.RawMessage) ([]any, error) {
	if len(raw) == 0 {
		return []any{}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var values []any
	if err := dec.Decode(&values); err != nil {
		return nil, err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, errors.New("trailing JSON")
	}
	if values == nil {
		values = []any{}
	}
	return values, nil
}

func stringArray(value any) ([]string, bool) {
	raw, ok := value.([]any)
	if !ok {
		if typed, ok := value.([]string); ok {
			return typed, true
		}
		return nil, false
	}
	values := make([]string, len(raw))
	for i, item := range raw {
		values[i], ok = item.(string)
		if !ok {
			return nil, false
		}
	}
	return values, true
}

func textLeaf(text string) map[string]any {
	return map[string]any{"text": text}
}

func textElement(typ, text string) map[string]any {
	return map[string]any{"type": typ, "children": []any{textLeaf(text)}}
}

func cardNode(card Card) map[string]any {
	node := map[string]any{
		"type": "flashcard",
		"id":   card.ID,
		"children": []any{
			textElement("flashcard_front", card.Front),
			textElement("flashcard_back", card.Back),
		},
	}
	if card.Image != nil {
		node["image"] = map[string]any{"assetId": card.Image.AssetID}
	}
	if card.Film != nil {
		node["film"] = map[string]any{"fileId": card.Film.FileID}
	}
	if card.BackImage != nil {
		node["backImage"] = map[string]any{"assetId": card.BackImage.AssetID}
	}
	if card.BackFilm != nil {
		node["backFilm"] = map[string]any{"fileId": card.BackFilm.FileID}
	}
	return node
}

// cardPictureKeys are a flashcard node's picture slots, front then back.
var cardPictureKeys = []string{"image", "backImage"}

// cardFilmKeys are a flashcard node's film slots, front then back.
var cardFilmKeys = []string{"film", "backFilm"}

// cardHasVisual holds when a flashcard node shows a picture or a film on
// either face.
func cardHasVisual(card map[string]any) bool {
	return card["image"] != nil || card["film"] != nil || card["backImage"] != nil || card["backFilm"] != nil
}

// cardImage reads a flashcard node's picture slot; validation has checked its
// shape.
func cardImage(card map[string]any, key string) *CardImage {
	image, ok := card[key].(map[string]any)
	if !ok {
		return nil
	}
	assetID, _ := image["assetId"].(string)
	return &CardImage{AssetID: assetID}
}

// cardFilm reads a flashcard node's film slot, as cardImage.
func cardFilm(card map[string]any, key string) *CardFilm {
	film, ok := card[key].(map[string]any)
	if !ok {
		return nil
	}
	fileID, _ := film["fileId"].(string)
	return &CardFilm{FileID: fileID}
}

func nodeText(node map[string]any) string {
	if node == nil {
		return ""
	}
	if text, ok := node["text"].(string); ok {
		return text
	}
	var result strings.Builder
	for _, child := range children(node) {
		result.WriteString(nodeText(child))
	}
	return result.String()
}

func hasTextDescendant(node map[string]any) bool {
	if _, ok := node["text"].(string); ok {
		return true
	}
	for _, child := range children(node) {
		if hasTextDescendant(child) {
			return true
		}
	}
	return false
}

// Nodes are nodes and every node under them, depth first.
func Nodes(nodes []map[string]any) []map[string]any {
	var out []map[string]any
	for _, node := range nodes {
		out = append(out, node)
		out = append(out, Nodes(children(node))...)
	}
	return out
}

func children(node map[string]any) []map[string]any {
	raw, _ := node["children"].([]any)
	values := make([]map[string]any, 0, len(raw))
	for _, value := range raw {
		if child, ok := value.(map[string]any); ok {
			values = append(values, child)
		}
	}
	return values
}

func firstChild(node map[string]any, typ string) map[string]any {
	for _, child := range children(node) {
		if child["type"] == typ {
			return child
		}
	}
	return nil
}

func childrenOfType(node map[string]any, typ string) []map[string]any {
	values := []map[string]any{}
	for _, child := range children(node) {
		if child["type"] == typ {
			values = append(values, child)
		}
	}
	return values
}

func childrenAnyOfType(node map[string]any, typ string) []any {
	values := childrenOfType(node, typ)
	out := make([]any, len(values))
	for i := range values {
		out[i] = values[i]
	}
	return out
}

func newID(prefix string) string {
	value := make([]byte, 5)
	_, _ = rand.Read(value)
	return prefix + "_" + hex.EncodeToString(value)
}

func set(values ...string) map[string]bool {
	result := make(map[string]bool, len(values))
	for _, value := range values {
		result[value] = true
	}
	return result
}

// ParagraphNode builds one plain paragraph block with a fresh stable id, for
// direct edits that insert text blocks.
func ParagraphNode(text string) map[string]any {
	node := textElement("p", text)
	node["id"] = newID("p")
	return node
}

// CardNode builds the Plate node of one flashcard; an empty id mints one.
func CardNode(card Card) map[string]any {
	if strings.TrimSpace(card.ID) == "" {
		card.ID = newID("c")
	}
	return cardNode(card)
}

// QuizQuestionNode converts one API-shaped question into its Plate node; a
// missing id is minted so a direct edit can add questions.
func QuizQuestionNode(question map[string]any) (map[string]any, error) {
	if id, _ := question["id"].(string); strings.TrimSpace(id) == "" {
		question["id"] = newID("q")
	}
	return quizQuestionNode(question)
}
