// Package embeds is the catalog of what a material document may hold: every
// element type with its keys and placement, the rich embed kinds (charts,
// diagrams, interactive HTML, embedded quizzes and flashcard sets) with their
// name in each layer, the material kinds, and the limits they share.
//
// Every layer is tested against it rather than run from it (openwiki/embeds.md):
// Go, the browser, the collaboration server and the pipeline keep their own
// validators and renderers, and each has a test comparing its lists with this
// catalog. `pnpm gen:openapi` writes it as JSON for the pipeline, as
// TypeScript for the browser and as Rust for the collaboration server; a type
// the catalog does not list is refused everywhere (Epo 2026-10-13).
package embeds

import (
	"fmt"
	"slices"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

// Version changes when a layer must change with the catalog.
const Version = 1

// Limits shared by every validator of an embed.
const (
	// HTMLEmbedMaxBytes bounds one interactive HTML snippet (UTF-8 bytes) and
	// HTMLEmbedMaxCount the interactive blocks of one document.
	HTMLEmbedMaxBytes = 64 << 10
	HTMLEmbedMaxCount = 10
	// BlockCaptionMax bounds an interactive block's caption (characters).
	BlockCaptionMax = 300
	// MermaidSourceMax bounds a Mermaid source in UTF-16 units (JavaScript's
	// length), mermaid's own maxTextSize; every layer refuses more (Epo
	// 2026-10-22).
	MermaidSourceMax = 50_000
	// A resizable block stores its width as a whole percentage in this range.
	MediaWidthMin = 20
	MediaWidthMax = 100
	// ListIndentMax bounds any block's indent (lists and indented
	// paragraphs): the editor stops at it and every validator refuses more
	// (Epo 2026-10-18).
	ListIndentMax = 8
)

// A note's table view (Epo 2026-11-12, AFFiNE's database look on Plate):
// lengths in UTF-16 units, counts per block, TableViewMaxCount per note.
const (
	TableViewIDMax      = 64
	TableViewNameMax    = 100
	TableViewCellMax    = 2000
	TableViewNumberMax  = 1_000_000_000_000_000
	TableViewColumnsMax = 20
	TableViewRowsMax    = 500
	TableViewViewsMax   = 8
	TableViewOptionsMax = 50
	TableViewMaxCount   = 20
)

// Material kinds.
const (
	Note       = "note"
	Quiz       = "quiz"
	Flashcards = "flashcards"
	Mindmap    = "mindmap"
	Diagram    = "diagram"
	// Canvas is a member's canvas (Epo 2026-11-09), drawn in a collaboration
	// room (Epo 2026-11-18): its document is one canvas_board block the room's
	// projection writes, naming the stored version, the board's images and films.
	Canvas = "canvas"
)

// allMaterials are the kinds whose documents hold Plate's elements; a canvas
// holds its one block only.
var allMaterials = []string{Note, Quiz, Flashcards, Mindmap, Diagram}

// Class is how an embed is stored, which decides most of its lifecycle.
type Class string

const (
	// ClassValue is an attribute of its node, replaced whole on every write.
	ClassValue Class = "value"
	// ClassLiveSource keeps its source in a shared text, so typing merges.
	ClassLiveSource Class = "live_source"
	// ClassLiveMap keeps its value in a shared map (Element.SharedMap): each
	// field and each entry of its inner maps (a chart's cells, a graph's
	// elements) is replaced whole on its own, so edits to different ones merge
	// and the same one takes the last writer.
	ClassLiveMap Class = "live_map"
	// ClassItem is a child material row with its own rooms, referenced from a
	// note by a material_ref node.
	ClassItem Class = "item"
)

// Surfaces an embed renders on.
const (
	SurfaceChat     = "chat"     // chat answers
	SurfaceNote     = "note"     // the note editor and its View
	SurfaceMaterial = "material" // a standalone material of its own
	SurfaceQuiz     = "quiz"     // inside a quiz question
	SurfaceShare    = "share"    // the public share pages
	SurfaceExport   = "export"   // DOCX, PDF and markdown export
)

// Index is what an element gives its document's index text, the text a
// note is searched and its effects read by (openwiki/embeds.md "Index text").
// Every element names one; there is no default.
type Index string

const (
	// IndexNone gives nothing (media, mentions and other inline voids,
	// html_embed).
	IndexNone Index = "none"
	// IndexText renders its children markdown-like: headings keep their level,
	// list items their bullets, tables their rows, code its fence, and
	// containers give each child's text.
	IndexText Index = "text"
	// IndexFigure renders a chart, plot or graph `block`.
	IndexFigure Index = "figure"
	// IndexMermaid gives the caption, then the source in a ```mermaid fence.
	IndexMermaid Index = "mermaid"
	// IndexQuestion renders a quiz question: stem, groups, parts, options, solutions.
	IndexQuestion Index = "question"
	// IndexItem gives the referenced item's text at the reference's place.
	IndexItem Index = "item"
	// IndexTableView gives a table view's title, then its first view's rows
	// as a Markdown table.
	IndexTableView Index = "table_view"
	// IndexEquation gives an equation's TeX (texExpression), `$…$` inline and
	// `$$…$$` a block, as the note's edit tools show it (Epo 2026-12-03).
	IndexEquation Index = "equation"
)

// IndexRules lists every index rule.
var IndexRules = []Index{IndexNone, IndexText, IndexFigure, IndexMermaid, IndexQuestion, IndexItem, IndexTableView,
	IndexEquation}

// Element is one element type a material document may hold.
type Element struct {
	Type   string `json:"type"`
	Index  Index  `json:"index"`
	Void   bool   `json:"void,omitempty"`
	Inline bool   `json:"inline,omitempty"`
	// TopLevel elements are only stored as top-level blocks.
	TopLevel bool `json:"topLevel,omitempty"`
	// Required keys besides type and children.
	Required []string `json:"required,omitempty"`
	// Fields is the closed set of keys the element may carry; nil leaves it
	// open (Plate's formatting keys).
	Fields []string `json:"fields,omitempty"`
	// Forbidden keys no stored element carries.
	Forbidden []string `json:"forbidden,omitempty"`
	// SharedText keys are held as shared text in a room, so typing merges.
	SharedText []string `json:"sharedText,omitempty"`
	// SharedMap keys are held as a shared map in a room (a Y.Map), each entry
	// replaced whole on its own, so edits to different fields merge. A chart's,
	// plot's or graph's is the figure map a quiz room holds too (Epo
	// 2026-11-16; openwiki/embeds.md, Live figures).
	SharedMap []string `json:"sharedMap,omitempty"`
	// SharedLists are the keys of a SharedMap value held as a list of maps
	// (a Y.Array of Y.Map), each entry's fields replaced whole on their own;
	// entries carrying an `id` are matched by it, others by index (a table
	// view's columns, rows and views).
	SharedLists []string `json:"sharedLists,omitempty"`
	// Assets are the paths naming editor assets ([] walks a list); the
	// children pass, asset pruning and clone rewrites follow them.
	Assets []string `json:"assets,omitempty"`
	// Resizable elements take a width (MediaWidthMin–MediaWidthMax %).
	Resizable bool `json:"resizable,omitempty"`
	// Children are the element types it holds, in order, when fixed.
	Children []string `json:"children,omitempty"`
	// Materials are the material kinds whose documents may hold it.
	Materials []string `json:"materials"`
}

// Fence is an embed's markdown form in notes: ```lang with a body.
type Fence struct {
	Lang string `json:"lang"`
	// Body is "json", "yaml" or "text" (the raw source).
	Body string `json:"body"`
}

// Edit names who may change an embed: the surfaces with a user editor and
// the agent tools that write it.
type Edit struct {
	User  []string `json:"user"`
	Agent []string `json:"agent"`
}

// Embed is one rich block kind and its name in each layer.
type Embed struct {
	Kind  string `json:"kind"`
	Class Class  `json:"class"`
	// Element is the node type a note holds it as; an item is a material_ref
	// whose refKind is the kind.
	Element string `json:"element"`
	Fence   Fence  `json:"fence"`
	// Materials are the material kinds that hold one as their whole document.
	Materials []string `json:"materials,omitempty"`
	// QuestionBlock kinds are question blocks too: quizzes, notes and chat
	// share one schema.
	QuestionBlock bool `json:"questionBlock,omitempty"`
	// QuestionMedia kinds are what add_question_media puts under a question.
	QuestionMedia bool     `json:"questionMedia,omitempty"`
	Surfaces      []string `json:"surfaces"`
	Edit          Edit     `json:"edit"`
	// Schema is the JSON Schema of the block the agent writes, when one is
	// checked before the validators.
	Schema map[string]any `json:"schema,omitempty"`
	// Rules are what the agent is told about the kind wherever it writes one:
	// the note format (agenttools) and the chat component (chat/schema.ts)
	// quote them.
	Rules string `json:"rules,omitempty"`
}

// MaterialKind is one kind of material row.
type MaterialKind struct {
	Kind string `json:"kind"`
	// Requires is the element its document must hold.
	Requires string `json:"requires,omitempty"`
	// Item kinds are edited in their own item rooms, and a note embeds one
	// through a material_ref whose refKind is the kind.
	Item bool `json:"item,omitempty"`
}

// Catalog is the whole generated value.
type Catalog struct {
	Version       int            `json:"version"`
	Elements      []Element      `json:"elements"`
	Embeds        []Embed        `json:"embeds"`
	MaterialKinds []MaterialKind `json:"materialKinds"`
	// Limits are by name (the Rust file declares each as a constant).
	Limits map[string]int `json:"limits"`
}

// Limit is one named bound, under the name every layer uses.
type Limit struct {
	Name  string `json:"name"`
	Value int    `json:"value"`
}

func plain(typ string, index Index) Element {
	return Element{Type: typ, Index: index, Materials: allMaterials}
}

func void(typ string, index Index) Element {
	e := plain(typ, index)
	e.Void = true
	return e
}

func inline(typ string, isVoid bool, index Index) Element {
	e := plain(typ, index)
	e.Inline, e.Void = true, isVoid
	return e
}

// media is an uploaded file: it names its editor asset, never a URL. Its
// caption is not indexed. One that does not resize stores no width (audio,
// Epo 2026-10-18).
func media(typ string, resizable bool) Element {
	e := void(typ, IndexNone)
	e.Required = []string{"assetId"}
	e.Forbidden = []string{"url", "src"}
	if !resizable {
		e.Forbidden = append(e.Forbidden, "width")
	}
	e.Assets = []string{"assetId"}
	e.Resizable = resizable
	return e
}

// figure is a chart, plot or graph: one question block under `block`, held
// live in rooms as the figure map a quiz room's block entry is (Epo
// 2026-10-17, 2026-11-16): its fields, a graph's board and elements by id, a
// chart's series, labels, names and values entry by entry.
func figure(typ string) Element {
	e := void(typ, IndexFigure)
	e.TopLevel = true
	e.Required = []string{"id", "block"}
	e.Fields = []string{"type", "id", "block", "children", "width"}
	e.SharedMap = []string{"block"}
	e.Resizable = true
	return e
}

// opaque are the bulk keys an item document never stores on its nodes.
var opaque = []string{"questions", "cards", "code"}

// textMarks are the text marks Plate draws as a style. The editor writes them
// on text only, so no element carries one.
var textMarks = []string{"color", "backgroundColor", "fontSize", "fontFamily"}

// Elements lists every element type in a stored document or a room. Plate's
// transient ones (a media placeholder while it uploads, the mention and slash
// inputs while typing) are documents' nodes too, so they are listed.
func Elements() []Element {
	elements := elementTypes()
	for i := range elements {
		elements[i].Forbidden = append(slices.Clone(elements[i].Forbidden), textMarks...)
	}
	return elements
}

func elementTypes() []Element {
	// An item's own elements: a note gives their text at its reference.
	quiz := plain("quiz", IndexText)
	quiz.Required = []string{"id"}
	quiz.Forbidden = append(append([]string{}, opaque...), "timeLimitMin")
	quiz.Children = []string{"quiz_question"}
	quiz.Materials = []string{Quiz}

	question := void("quiz_question", IndexQuestion)
	question.Required = []string{"id", "question"}
	question.Forbidden = append(append([]string{}, opaque...),
		"questionType", "level", "points", "rubrics", "pairs", "acceptedAnswers", "hints",
		"correctOptionIds", "correctBoolean")
	question.Assets = []string{
		"question.stem[].image.assetId",
		"question.groups[].blocks[].image.assetId",
		"question.parts[].blocks[].image.assetId",
		"question.parts[].solution[].image.assetId",
	}
	question.Materials = []string{Quiz}

	cards := plain("flashcards", IndexText)
	cards.Required = []string{"id"}
	cards.Forbidden = opaque
	cards.Children = []string{"flashcard"}
	cards.Materials = []string{Flashcards}

	card := plain("flashcard", IndexText)
	card.Required = []string{"id"}
	card.Forbidden = opaque
	card.Children = []string{"flashcard_front", "flashcard_back"}
	card.Assets = []string{"image.assetId", "backImage.assetId"}
	card.Materials = []string{Flashcards}

	front, back := plain("flashcard_front", IndexText), plain("flashcard_back", IndexText)
	front.Materials, back.Materials = []string{Flashcards}, []string{Flashcards}

	mermaid := plain("mermaid", IndexMermaid)
	mermaid.Required = []string{"id", "source"}
	mermaid.Forbidden = opaque
	mermaid.SharedText = []string{"source"}
	mermaid.Resizable = true
	mermaid.Children = []string{"mermaid_caption"}

	// No live, index or effects work for html_embed (Epo 2026-10-17).
	html := void("html_embed", IndexNone)
	html.TopLevel = true
	html.Required = []string{"id", "html"}
	html.Fields = []string{"type", "id", "html", "caption", "children"}

	ref := void("material_ref", IndexItem)
	ref.TopLevel = true
	ref.Required = []string{"id", "materialId", "refKind"}
	ref.Forbidden = []string{"pending"}
	ref.Materials = []string{Note}

	video := void("video", IndexNone)
	video.Required = []string{"provider", "videoId"}
	video.Forbidden = []string{"assetId", "url", "src"}
	video.Resizable = true

	// A film (a ManimGX .cmv file) a note shows, view-only: a live link to the
	// file by id, read with the reader's own access (Epo 2026-11-27).
	film := void("film", IndexNone)
	film.TopLevel = true
	film.Required = []string{"id", "fileId"}
	film.Resizable = true
	film.Fields = []string{"type", "id", "fileId", "children", "width", "transparent", "hideControls"}
	film.Forbidden = []string{"assetId", "url", "src"}
	film.Materials = []string{Note}

	// A canvas's one block, written by its room's projection: the stored
	// version projected, the board's images, editor assets of the canvas, and
	// the film files its cards show.
	canvas := void("canvas_board", IndexNone)
	canvas.TopLevel = true
	canvas.Required = []string{"id", "version", "images"}
	canvas.Fields = []string{"type", "id", "children", "version", "images", "films"}
	canvas.Assets = []string{"images[].assetId"}
	canvas.Materials = []string{Canvas}

	// A note's table view: its block a live map whose columns, rows and views
	// merge entry by entry.
	tableView := void("table_view", IndexTableView)
	tableView.TopLevel = true
	tableView.Required = []string{"id", "block"}
	tableView.Fields = []string{"type", "id", "block", "children"}
	tableView.SharedMap = []string{"block"}
	tableView.SharedLists = []string{"columns", "rows", "views"}
	tableView.Materials = []string{Note}

	return []Element{
		plain("p", IndexText),
		plain("h1", IndexText), plain("h2", IndexText), plain("h3", IndexText),
		plain("h4", IndexText), plain("h5", IndexText), plain("h6", IndexText),
		plain("blockquote", IndexText),
		void("hr", IndexNone),
		plain("code_block", IndexText), plain("code_line", IndexText),
		plain("table", IndexText), plain("tr", IndexText), plain("td", IndexText), plain("th", IndexText),
		void("toc", IndexNone),
		plain("callout", IndexText),
		plain("column_group", IndexText), plain("column", IndexText),
		void("equation", IndexEquation),
		inline("inline_equation", true, IndexEquation),
		inline("a", false, IndexText),
		// The other inline voids hold no text of their own: a mention's name
		// and the transient inputs stay out.
		inline("mention", true, IndexNone),
		inline("mention_input", true, IndexNone),
		inline("slash_input", true, IndexNone),
		media("img", true), media("audio", false),
		video,
		film,
		canvas,
		// An upload in progress holds nothing yet.
		void("placeholder", IndexNone),
		figure("chart"), figure("plot"), figure("graph"),
		tableView,
		html,
		mermaid, plain("mermaid_caption", IndexText),
		ref,
		quiz, question,
		cards, card, front, back,
	}
}

// Embeds lists the rich block kinds.
func Embeds() []Embed {
	writeNote := []string{"create_material", "edit_document"}
	return []Embed{
		{
			Kind: "chart", Class: ClassLiveMap, Element: "chart",
			Fence:         Fence{Lang: "chart", Body: "json"},
			QuestionBlock: true, QuestionMedia: true,
			Surfaces: []string{SurfaceChat, SurfaceNote, SurfaceQuiz, SurfaceShare, SurfaceExport},
			Edit: Edit{
				User:  []string{SurfaceNote, SurfaceQuiz},
				Agent: []string{"create_material", "edit_document", "add_question_media"},
			},
			Schema: chartSchema(),
		},
		{
			Kind: "plot", Class: ClassLiveMap, Element: "plot",
			Fence:         Fence{Lang: "plot", Body: "json"},
			QuestionBlock: true, QuestionMedia: true,
			Surfaces: []string{SurfaceChat, SurfaceNote, SurfaceQuiz, SurfaceShare, SurfaceExport},
			// Notes edit a plot (Epo 2026-10-17); a quiz shows one.
			Edit: Edit{
				User:  []string{SurfaceNote},
				Agent: []string{"create_material", "edit_document", "add_question_media"},
			},
			Schema: plotSchema(),
		},
		{
			// The agent writes no graph; a fence still converts (paste, export).
			Kind: "graph", Class: ClassLiveMap, Element: "graph",
			Fence:         Fence{Lang: "graph", Body: "json"},
			QuestionBlock: true,
			Surfaces:      []string{SurfaceNote, SurfaceQuiz, SurfaceShare, SurfaceExport},
			Edit:          Edit{User: []string{SurfaceNote, SurfaceQuiz}, Agent: []string{}},
		},
		{
			// The chat agent reads a table view (index text) but writes none;
			// MCP's note writes take its fence (Epo 2026-12-05).
			Kind: "table_view", Class: ClassLiveMap, Element: "table_view",
			Fence:    Fence{Lang: "table-view", Body: "json"},
			Surfaces: []string{SurfaceNote, SurfaceShare, SurfaceExport},
			Edit:     Edit{User: []string{SurfaceNote}, Agent: []string{}},
		},
		{
			Kind: "film", Class: ClassValue, Element: "film", QuestionBlock: true, QuestionMedia: true,
			Schema:   obj(map[string]any{"type": map[string]any{"const": "film"}, "fileId": map[string]any{"type": "string", "minLength": 1, "maxLength": fieldlimits.QuestionID}}, "type", "fileId"),
			Fence:    Fence{Lang: "film", Body: "json"},
			Surfaces: []string{SurfaceNote, SurfaceQuiz, SurfaceShare},
			Edit:     Edit{User: []string{SurfaceNote, SurfaceQuiz}, Agent: []string{"create_material", "edit_document", "add_question_media"}},
			Rules:    "Prefer a Manim film to a graph or chart for richer visuals, especially animation, 3D and interactive demonstrations. Use an existing accessible .cmv file ID. Never invent IDs.",
		},
		{
			Kind: "html_embed", Class: ClassValue, Element: "html_embed",
			Fence:    Fence{Lang: "html-embed", Body: "yaml"},
			Surfaces: []string{SurfaceChat, SurfaceNote, SurfaceShare, SurfaceExport},
			Edit:     Edit{User: []string{SurfaceNote}, Agent: writeNote},
			Rules:    htmlEmbedRules,
		},
		{
			Kind: "mermaid", Class: ClassLiveSource, Element: "mermaid",
			// No chat block: the agent makes no Mermaid (Epo 2026-10-25).
			Fence:     Fence{Lang: "mermaid", Body: "text"},
			Materials: []string{Mindmap, Diagram},
			Surfaces:  []string{SurfaceNote, SurfaceMaterial, SurfaceShare, SurfaceExport},
			// The agent only rewrites a block a learner added.
			Edit: Edit{User: []string{SurfaceNote, SurfaceMaterial}, Agent: []string{"edit_document"}},
		},
		{
			Kind: "quiz", Class: ClassItem, Element: "material_ref",
			Fence:     Fence{Lang: "quiz", Body: "yaml"},
			Materials: []string{Quiz},
			Surfaces:  []string{SurfaceNote, SurfaceMaterial, SurfaceShare, SurfaceExport},
			Edit: Edit{
				User:  []string{SurfaceNote, SurfaceMaterial},
				Agent: []string{"create_material", "edit_document", "add_questions", "add_question_media"},
			},
		},
		{
			Kind: "flashcards", Class: ClassItem, Element: "material_ref",
			Fence:     Fence{Lang: "flashcards", Body: "yaml"},
			Materials: []string{Flashcards},
			Surfaces:  []string{SurfaceNote, SurfaceMaterial, SurfaceShare, SurfaceExport},
			Edit:      Edit{User: []string{SurfaceNote, SurfaceMaterial}, Agent: writeNote},
		},
	}
}

// htmlEmbedRules are the HTML embed's rules: notes and chat draw it in the
// same sandboxed frame (src/features/materials/HtmlEmbed.tsx, embed/).
var htmlEmbedRules = fmt.Sprintf("The html is one small snippet under %d KB: inline CSS and "+
	"script; a library may load (script src, stylesheet link or module import) only from "+
	"https://cdnjs.cloudflare.com, https://cdn.jsdelivr.net, https://esm.sh or https://unpkg.com "+
	"at an exact version, and nothing else reaches the network (no other src or href, no "+
	"fetch, no navigating the page); colours only from the provided variables --bg, --fg, "+
	"--muted, --accent and --border so it follows the light and dark theme, height fitting "+
	"its content with no vh or vw units. The frame already gives the body the page's font "+
	"(--font), text colour, no margin and a transparent background, and form controls the "+
	"accent colour, so style only what differs.", HTMLEmbedMaxBytes>>10)

// RulesOf returns the agent rules of an embed kind.
func RulesOf(kind string) string {
	for _, e := range Embeds() {
		if e.Kind == kind {
			return e.Rules
		}
	}
	return ""
}

// MaterialKinds lists the material kinds and what each document must hold.
func MaterialKinds() []MaterialKind {
	return []MaterialKind{
		{Kind: Note},
		{Kind: Quiz, Requires: "quiz", Item: true},
		{Kind: Flashcards, Requires: "flashcards", Item: true},
		{Kind: Mindmap, Requires: "mermaid"},
		{Kind: Diagram, Requires: "mermaid"},
		{Kind: Canvas, Requires: "canvas_board"},
	}
}

// Limits lists the embed limits, then the question bounds every question
// validator shares (fieldlimits.QuestionBounds).
func Limits() []Limit {
	out := []Limit{
		{"HTML_EMBED_MAX_BYTES", HTMLEmbedMaxBytes},
		{"HTML_EMBED_MAX_COUNT", HTMLEmbedMaxCount},
		{"BLOCK_CAPTION_MAX", BlockCaptionMax},
		{"MERMAID_SOURCE_MAX", MermaidSourceMax},
		{"MEDIA_WIDTH_MIN", MediaWidthMin},
		{"MEDIA_WIDTH_MAX", MediaWidthMax},
		{"LIST_INDENT_MAX", ListIndentMax},
		{"TABLE_VIEW_ID_MAX", TableViewIDMax},
		{"TABLE_VIEW_NAME_MAX", TableViewNameMax},
		{"TABLE_VIEW_CELL_MAX", TableViewCellMax},
		{"TABLE_VIEW_NUMBER_MAX", TableViewNumberMax},
		{"TABLE_VIEW_COLUMNS_MAX", TableViewColumnsMax},
		{"TABLE_VIEW_ROWS_MAX", TableViewRowsMax},
		{"TABLE_VIEW_VIEWS_MAX", TableViewViewsMax},
		{"TABLE_VIEW_OPTIONS_MAX", TableViewOptionsMax},
		{"TABLE_VIEW_MAX_COUNT", TableViewMaxCount},
		{"CARD_FRONT_MAX", fieldlimits.CardFront},
		{"CARD_BACK_MAX", fieldlimits.CardBack},
		{"CARD_COUNT_MAX", fieldlimits.CardCount},
		{"CANVAS_BOARD_MAX", fieldlimits.CanvasBoardBytes},
	}
	for _, name := range fieldlimits.QuestionBoundNames() {
		out = append(out, Limit{name, fieldlimits.QuestionBounds[name]})
	}
	return out
}

// Get returns the whole catalog.
func Get() Catalog {
	limits := map[string]int{}
	for _, l := range Limits() {
		limits[l.Name] = l.Value
	}
	return Catalog{
		Version:       Version,
		Elements:      Elements(),
		Embeds:        Embeds(),
		MaterialKinds: MaterialKinds(),
		Limits:        limits,
	}
}

// ElementOf returns the element of type typ.
func ElementOf(typ string) (Element, bool) {
	for _, e := range Elements() {
		if e.Type == typ {
			return e, true
		}
	}
	return Element{}, false
}

// MediaSchemas are the schemas of the kinds add_question_media writes, by kind.
func MediaSchemas() map[string]any {
	out := map[string]any{}
	for _, e := range Embeds() {
		if e.QuestionMedia {
			out[e.Kind] = e.Schema
		}
	}
	return out
}

func obj(props map[string]any, required ...string) map[string]any {
	schema := map[string]any{"type": "object", "additionalProperties": false, "properties": props}
	if len(required) > 0 {
		schema["required"] = required
	}
	return schema
}

var number = map[string]any{"type": "number"}

func list(min, max int, items map[string]any) map[string]any {
	return map[string]any{"type": "array", "minItems": min, "maxItems": max, "items": items}
}

// chartSchema and plotSchema mirror questions.ValidateBlock, which stays the
// backstop; the retrieval service checks agent media against them first.
func chartSchema() map[string]any {
	title := map[string]any{"type": "string", "maxLength": fieldlimits.QuestionChartTitle}
	return obj(map[string]any{
		"type":   map[string]any{"const": "chart"},
		"kind":   map[string]any{"enum": []string{"bar", "hbar", "line", "area", "pie", "stacked"}},
		"title":  title,
		"labels": list(1, fieldlimits.QuestionChartLabels, map[string]any{"type": "string", "maxLength": fieldlimits.QuestionChartLabel}),
		"series": list(1, fieldlimits.QuestionChartSeries, obj(map[string]any{
			// null is an empty cell, drawn as nothing.
			"name": map[string]any{"type": "string", "maxLength": fieldlimits.QuestionChartSeriesName}, "values": map[string]any{"type": "array", "items": map[string]any{
				"type": []string{"number", "null"}, "minimum": -fieldlimits.QuestionChartValue, "maximum": fieldlimits.QuestionChartValue,
			}},
		}, "name", "values")),
		"xTitle": title, "yTitle": title,
		"gridlines": map[string]any{"enum": []string{"normal", "fine"}},
	}, "type", "kind", "title", "labels", "series")
}

func plotSchema() map[string]any {
	title := map[string]any{"type": "string", "maxLength": fieldlimits.QuestionPlotTitle}
	name := map[string]any{"type": "string", "maxLength": fieldlimits.QuestionPlotLabel}
	return obj(map[string]any{
		"type": map[string]any{"const": "plot"}, "kind": map[string]any{"enum": []string{"line", "scatter"}},
		"title": title, "xTitle": title, "yTitle": title, "unit": title,
		// A scatter series needs one point, a line two (questions.ValidateBlock).
		"series": list(1, fieldlimits.QuestionPlotSeries, obj(map[string]any{
			"name":   name,
			"points": list(1, fieldlimits.QuestionPlotPoints, list(2, 2, number)),
		}, "name", "points")),
		"lines": list(0, fieldlimits.QuestionPlotMarks, obj(map[string]any{
			"axis": map[string]any{"enum": []string{"x", "y"}}, "value": number, "label": name,
		}, "axis", "value")),
		"marks": list(0, fieldlimits.QuestionPlotMarks, obj(map[string]any{
			"x": number, "y": number, "label": name,
		}, "x", "y", "label")),
	}, "type", "title", "xTitle", "yTitle", "series")
}
