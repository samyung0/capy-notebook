// Package boardcatalog lists every kind of thing a drawing board may hold: the canvas
// elements and blocks, which board takes each (a question's answer board or the
// workspace canvas), each one's stored keys and their values, BlockSuite's enums
// those read, the limits their checks use and the picture emoji. `pnpm
// gen:openapi` writes it for the browser, whose loader, toolbar and preview read it
// (openwiki/frontend/plate-editor.md, Epo 2026-11-09), and for the collaboration
// server, whose board writer checks an agent's records against the same keys
// (todo-canvas-mcp.md §6.1).
package boardcatalog

import (
	"slices"
	"strconv"
	"strings"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

// The boards. A kind lists the ones that may hold it.
const (
	Question  = "question"
	Workspace = "workspace"
)

var both = []string{Question, Workspace}

// Key is one stored key of an element or a block, read from its Y map as stored.
// Value names its value's rule (Values); the browser (boardRules.ts) and the
// collaboration server each hold a rule per name. A key the table doesn't list
// doesn't fit.
type Key struct {
	Name     string `json:"name"`
	Required bool   `json:"required"`
	// Unset: the key may hold `undefined`, which counts as no value.
	Unset bool   `json:"unset"`
	Value string `json:"value"`
}

// Values are the value names a key may use besides the parameterised ones:
//
//   - plain values: string, number, positive (above 0), boolean, colour (BlockSuite's
//     Color), place (the "[x,y,w,h]" string), box (4 numbers), pair (2 numbers),
//     booleans (an object of booleans), maxWidth (false or a number), listOrder (null
//     or a number), axisMax (above 0, up to AXIS_MAX) and pitch (a solid's tilt, up
//     to PITCH_MAX either way);
//   - ids and Yjs values: id (equals its entity's key), text (a Yjs text of plain
//     runs and formats), strokePoints (one binary value, strokePoints.ts), children
//     (a block's child ids, a Yjs array) and surfaceElements (the surface's boxed map
//     of element id to element);
//   - shaped plain values, as BlockSuite's: connection (a connector's end, by id or
//     at a point), shadow, labelStyle, labelOffset and labelConstraints;
//   - maps of id: groupChildren (to true), mindmapChildren (to its node: index,
//     parent?, collapsed?) and booleanMap (to a boolean);
//   - a note's parts: background (a colour, or a map of its colours' strings) and
//     edgeless (its nested style);
//   - geometry: polygonCorners (a `polygon` shape's 3 to SHAPE_CORNERS_MAX corners,
//     shares of its box), marksFrame (the box a dragged polygon's marks are shared
//     on) and solidForm (a solid's stacked parts, each with its id and sizes);
//   - card checks: card:link, card:material and card:picture. Each is a string, and
//     every key of a card with the same card value is checked together by that
//     card's rule (a link's address and video id, a material's kind, id and title, a
//     picture's kind, reference and label), as the card's renderer reads them.
//
// The parameterised ones are enum:<name> (one of Enums[name]), upTo:<LIMIT> (a
// string up to Limits[LIMIT] characters) and keyed:<LIMIT>:<item>: a keyed list, a
// map of item id to {order, element}, up to twice LIMIT (two people's adds merge)
// with each element as its item (KeyedItems) takes it.
var Values = []string{
	"string", "number", "positive", "boolean", "colour", "place", "box", "pair",
	"booleans", "maxWidth", "listOrder", "axisMax",
	"id", "text", "strokePoints", "children", "surfaceElements",
	"connection", "shadow", "labelStyle", "labelOffset", "labelConstraints",
	"groupChildren", "mindmapChildren", "booleanMap",
	"background", "edgeless",
	"polygonCorners", "marksFrame", "solidForm", "depthScale", "depthAngle", "pitch", "statisticsData",
	"card:link", "card:material", "card:picture",
}

// KeyedItems are a keyed list's items: a plane's graph elements, each checked as
// every graph's (the graph model's one element check, Epo 2026-11-16, D10), a bar
// chart's bars and a pie's labels and lines (Epo 2026-11-22), a shape's marks
// (graph elements stored by place, capped per shape type they were made on, Epo
// 2026-12-06) and a solid's marks (by part id).
var KeyedItems = []string{"graphElement", "bar", "pieLabel", "spoke", "shapeMark", "solidMark"}

// Assets is what a kind brings onto a board beside its stored keys
// (todo-canvas-picture-renderer.md §12): File is one of AssetFiles, and
// Counts says it is one of the BOARD_IMAGES_MAX pictures a board holds, which
// the server resolves each time it draws the board (Epo 2026-12-10).
type Assets struct {
	File   string `json:"file"`
	Counts bool   `json:"counts"`
}

// AssetFiles are what a kind's Assets.File names:
//
//   - none: nothing beyond its keys;
//   - picture: a picture file the board names by its `sourceId` (an image
//     asset, sent with a draw);
//   - film: a film's file, drawn as its stored first frame (§12: films join
//     question boards after their mock, as one of the 10);
//   - material: a workspace material by its id (a quiz, a flashcard set, a
//     film), opened, never kept with the board;
//   - outside: what the board shows from elsewhere and never keeps (an emoji
//     of the app's, a KLIPY GIF, a link's page).
var AssetFiles = []string{"none", "picture", "film", "material", "outside"}

// Pictures are how a picture of the board kept for it (Done's in the
// browser, the server's picture renderer) draws a kind:
//
//   - itself: as the editor shows it;
//   - frame: its stored first frame (a film, §12);
//   - nothing: nothing of its own (a group: what it holds draws);
//   - refused: no board the server draws holds it (the question board does
//     not), so the renderer refuses it.
var Pictures = []string{"itself", "frame", "nothing", "refused"}

// Cards are how a workspace canvas's list card (`drawBoardPreview`) draws a
// kind:
//
//   - sketch: its own light sketch (a picture is a grey box, a note's
//     paragraphs and lists are its lines);
//   - frame: its stored first frame (a film, §12);
//   - titled: a card with its title and kind;
//   - nothing: nothing (a group and a mind map, whose nodes are shapes; a
//     link or picture card, which only the MCP viewer draws).
var Cards = []string{"sketch", "frame", "titled", "nothing"}

// Element is a kind on the canvas layer (the surface's elements).
type Element struct {
	Type    string   `json:"type"`
	Boards  []string `json:"boards"`
	Assets  Assets   `json:"assets"`
	Picture string   `json:"picture"`
	Card    string   `json:"card"`
	Keys    []Key    `json:"keys"`
}

// Block is a kind on the block tree, with the blocks it may sit under.
type Block struct {
	Flavour string   `json:"flavour"`
	Parents []string `json:"parents"`
	Boards  []string `json:"boards"`
	Assets  Assets   `json:"assets"`
	Picture string   `json:"picture"`
	Card    string   `json:"card"`
	Keys    []Key    `json:"keys"`
}

// noAssets is a kind that brings nothing onto a board.
var noAssets = Assets{File: "none"}

// Prop is a block prop only the boards listed hold, beside the ones every board's
// block of its flavour holds. The browser's board rules (boardRules.ts) check its
// value.
type Prop struct {
	Flavour string   `json:"flavour"`
	Name    string   `json:"name"`
	Boards  []string `json:"boards"`
}

// The picture frame and coordinate guard shared with MCP preview requests.
const (
	AnswerAreaWidth  = 1920
	AnswerAreaHeight = 1200
	NumberMax        = 1_000_000_000_000
)

// Catalog is the whole list.
type Catalog struct {
	Boards   []string  `json:"boards"`
	Elements []Element `json:"elements"`
	Blocks   []Block   `json:"blocks"`
	Props    []Prop    `json:"props"`
	// What BlockSuite's `surface.addElement({type, <inputs>})` writes for each
	// element type beyond its inputs, by stored key. BlockSuite fills an element's
	// field defaults only when it creates one, never on load (unlike a block's
	// props), and its renderer reads them unchecked (rough.js draws NaN from a rect
	// with no radius), so collab's board writer writes them on an agent's add. Left
	// out: id, type, index, seed, xywh, the Yjs-typed keys, and strokes, which no
	// agent adds. boardRules.corpus.test.ts holds them equal to BlockSuite's own.
	Defaults map[string]map[string]any `json:"defaults"`
	// BlockSuite's enums the keys read, as its own (`@blocksuite/affine/model`;
	// boardRules.corpus.test.ts holds them equal), so neither the preview nor the
	// collaboration server loads BlockSuite. Each value is a string or an int.
	Enums  map[string][]any `json:"enums"`
	Limits map[string]int64 `json:"limits"`
	// The numbers an element or block holds, each kept to what the editor makes
	// (Epo 2026-12-12): collab refuses an agent's write on any canvas past one, the
	// picture renderer a board past one, and the browser's Done a board the server
	// draws past one.
	Ranges []Range `json:"ranges"`
	// The emoji a picture may show, by code points: Noto Animated Emoji (Google, CC
	// BY 4.0, credited on the Credits page), resized in public/emoji/noto.
	Emoji []string `json:"emoji"`
	// The sizes an angle mark's arc and label distance take (`arcScale`,
	// `labelDistance` on graph angles and solid angle marks), as multiples of
	// the drawn default (Epo 2026-12-15).
	AngleScales []float64 `json:"angleScales"`
}

// AngleScale reports whether n is one of the catalog's angle mark sizes.
func AngleScale(n float64) bool { return slices.Contains(Get().AngleScales, n) }

// AngleScalesText lists the angle mark sizes for a refusal: "0.5, 1, 1.5, 2 or 3".
func AngleScalesText() string {
	scales := Get().AngleScales
	text := make([]string, len(scales))
	for i, n := range scales {
		text[i] = strconv.FormatFloat(n, 'g', -1, 64)
	}
	return strings.Join(text[:len(text)-1], ", ") + " or " + text[len(text)-1]
}

// Range keeps a number of the kinds listed (every kind when none are) from Min
// to Max. What is a stored key (a block's without `prop:`) or a number each layer
// works out the same way: "xywh width" and "xywh height", "rows" (a plane's
// elements) and "axisMax ÷ axisStep" (a chart's lines, defaults 10 and 2). An
// absent value is in range. Every other number an element or block holds is
// kept within NUMBER_MAX either way.
type Range struct {
	Kinds []string `json:"kinds"`
	What  string   `json:"what"`
	Min   float64  `json:"min"`
	Max   float64  `json:"max"`
}

// ranges are the editor's ranges (Epo 2026-12-12), from the limits: line widths as
// BlockSuite's LineWidth offers them (model/src/consts/line.ts), a highlighter's as
// its menu does, the roughness the editor writes (the default), a rect's corner
// radius in pixels, a plane's zoom either way (graph/view.ts), its rows, a chart's numbered
// lines (boardChart.ts axisAbove) and an element's side as a resize stops
// (BlockSuite's interactivity manager).
func ranges(limits map[string]int64, defaults map[string]map[string]any) []Range {
	limit := func(name string) float64 {
		value, ok := limits[name]
		if !ok {
			panic("no limit " + name)
		}
		return float64(value)
	}
	roughness := func(kind string) float64 { return defaults[kind]["roughness"].(float64) }
	lineMin, lineMax := limit("LINE_WIDTH_MIN"), limit("LINE_WIDTH_MAX")
	side := limit("ELEMENT_SIDE_MAX")
	return []Range{
		{Kinds: []string{"shape", "connector"}, What: "strokeWidth", Min: lineMin, Max: lineMax},
		{Kinds: []string{"brush"}, What: "lineWidth", Min: lineMin, Max: lineMax},
		{Kinds: []string{"highlighter"}, What: "lineWidth", Min: limit("HIGHLIGHTER_WIDTH_MIN"), Max: limit("HIGHLIGHTER_WIDTH_MAX")},
		{Kinds: []string{"shape"}, What: "roughness", Max: roughness("shape")},
		{Kinds: []string{"connector"}, What: "roughness", Max: roughness("connector")},
		{Kinds: []string{"shape"}, What: "radius", Max: limit("RADIUS_MAX")},
		{Kinds: []string{"plane"}, What: "ppu", Min: 1 / limit("PLANE_ZOOM_MAX"), Max: limit("PLANE_ZOOM_MAX")},
		{Kinds: []string{"plane"}, What: "ppuY", Min: 1 / limit("PLANE_ZOOM_MAX"), Max: limit("PLANE_ZOOM_MAX")},
		{Kinds: []string{"plane"}, What: "rows", Max: limit("ELEMENTS_MAX")},
		{Kinds: []string{"chart"}, What: "axisMax ÷ axisStep", Max: limit("AXIS_LINES_MAX")},
		{Kinds: []string{}, What: "xywh width", Max: side},
		{Kinds: []string{}, What: "xywh height", Max: side},
	}
}

// req is a key that must be there and hold a value.
func req(name, value string) Key { return Key{Name: name, Required: true, Value: value} }

// opt is a key that may be absent or hold `undefined`.
func opt(name, value string) Key { return Key{Name: name, Unset: true, Value: value} }

// element is an element type's keys after every element's: its type (which picks
// its keys) and its id (its key in the surface's map).
func element(own ...Key) []Key {
	return append([]Key{
		opt("comments", "booleans"),
		opt("hidden", "boolean"),
		req("id", "id"),
		opt("index", "string"),
		opt("lockedBySelf", "boolean"),
		opt("seed", "number"),
		req("type", "string"),
	}, own...)
}

// A brush's and a highlighter's keys. A stroke always has its points: the model
// reads them on every frame.
var stroke = element(
	opt("color", "colour"),
	opt("lineWidth", "number"),
	req("points", "strokePoints"),
	opt("rotate", "number"),
	req("xywh", "place"),
)

// unsetProps are the props whose BlockSuite default is `undefined`. Loading fills
// only an absent prop, so any other prop holding `undefined` stays so, and is no
// value.
var unsetProps = []string{
	"comments", "meta:createdAt", "meta:createdBy", "meta:updatedAt", "meta:updatedBy", "textAlign",
}

// block is a flavour's keys: every block's, then its props (`prop:` + the name),
// which may hold `undefined` only as unsetProps says. Loading writes a missing
// default prop, so props may be absent unless a card's renderer needs them.
func block(props ...Key) []Key {
	keys := []Key{
		req("sys:children", "children"),
		req("sys:flavour", "string"),
		opt("sys:id", "id"),
		opt("sys:version", "number"),
	}
	for _, p := range props {
		p.Unset = slices.Contains(unsetProps, p.Name)
		p.Name = "prop:" + p.Name
		keys = append(keys, p)
	}
	return keys
}

// meta is who wrote a paragraph, list or image and when, which their schemas
// declare.
var meta = []Key{
	opt("meta:createdAt", "number"),
	opt("meta:createdBy", "string"),
	opt("meta:updatedAt", "number"),
	opt("meta:updatedBy", "string"),
}

// card is a capy card's keys: its place, turn and order, then its own props, each
// a string its card value checks with the others (Values).
func card(value string, own ...string) []Key {
	props := []Key{
		opt("index", "string"),
		opt("lockedBySelf", "boolean"),
		req("rotate", "number"),
		req("xywh", "place"),
	}
	for _, name := range own {
		props = append(props, req(name, value))
	}
	return block(props...)
}

func with(keys []Key, more ...Key) []Key { return append(slices.Clone(keys), more...) }

// Get is the catalog.
func Get() Catalog {
	c := Catalog{
		Boards: both,
		// Each element type's stored keys: BlockSuite's `@field`s, ours on the cards.
		// A connector's place comes from its ends, and a group's and a mind map's from
		// what they hold, so they store none.
		Elements: []Element{
			{Type: "brush", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: stroke},
			{Type: "highlighter", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: stroke},
			{Type: "shape", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				opt("color", "colour"),
				// A `polygon`'s own corners (vendored local change 88); other types
				// ignore them. A `polygon` holds them (boardRules' and collab's
				// whole-shape check).
				opt("corners", "polygonCorners"),
				opt("fillColor", "colour"),
				opt("filled", "boolean"),
				opt("fontFamily", "string"),
				opt("fontSize", "number"),
				opt("fontStyle", "enum:fontStyle"),
				opt("fontWeight", "enum:fontWeight"),
				// The board polygon a `polygon` was made from by a dragged corner,
				// whose marks it draws (vendored local change 88).
				opt("from", "enum:boardPolygon"),
				// A circle's or flat polygon's marks (Epo 2026-12-06, N1), capped on
				// each shape type they were made on.
				opt("marks", "keyed:SHAPE_MARKS_MAX:shapeMark"),
				// The box a dragged `polygon`'s marks are shared on (vendored local
				// change 88), bounded so they reach at most 66 boxes.
				opt("marksFrame", "marksFrame"),
				opt("maxWidth", "maxWidth"),
				opt("padding", "pair"),
				opt("radius", "number"),
				opt("rotate", "number"),
				opt("roughness", "number"),
				opt("shadow", "shadow"),
				opt("shapeStyle", "enum:shapeStyle"),
				// The renderer and the hit test pick by it; BlockSuite always stores it.
				req("shapeType", "enum:shapeType"),
				opt("strokeColor", "colour"),
				opt("strokeStyle", "enum:strokeStyle"),
				opt("strokeWidth", "number"),
				opt("text", "text"),
				opt("textAlign", "enum:textAlign"),
				opt("textHorizontalAlign", "enum:textAlign"),
				opt("textResizing", "enum:textResizing"),
				opt("textVerticalAlign", "enum:textVerticalAlign"),
				req("xywh", "place"),
			)},
			{Type: "connector", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				opt("frontEndpointStyle", "enum:pointStyle"),
				opt("labelConstraints", "labelConstraints"),
				opt("labelDisplay", "boolean"),
				opt("labelOffset", "labelOffset"),
				opt("labelStyle", "labelStyle"),
				opt("labelXYWH", "box"),
				req("mode", "enum:connectorMode"),
				opt("rearEndpointStyle", "enum:pointStyle"),
				opt("rough", "boolean"),
				opt("roughness", "number"),
				req("source", "connection"),
				opt("stroke", "colour"),
				opt("strokeStyle", "enum:connectorStrokeStyle"),
				opt("strokeWidth", "number"),
				req("target", "connection"),
				opt("text", "text"),
			)},
			{Type: "text", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				opt("color", "colour"),
				opt("fontFamily", "string"),
				opt("fontSize", "number"),
				opt("fontStyle", "enum:fontStyle"),
				opt("fontWeight", "enum:fontWeight"),
				opt("hasMaxWidth", "boolean"),
				opt("rotate", "number"),
				req("text", "text"),
				opt("textAlign", "enum:textAlign"),
				req("xywh", "place"),
			)},
			{Type: "group", Boards: both, Assets: noAssets, Picture: "nothing", Card: "nothing", Keys: element(
				req("children", "groupChildren"),
				req("title", "text"),
			)},
			// A plane holds a graph, whose elements are checked as every graph's.
			{Type: "plane", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				req("elements", "keyed:ELEMENTS_MAX:graphElement"),
				opt("fit", "boolean"),
				opt("axisArrows", "boolean"),
				opt("borderless", "boolean"),
				opt("darkHatch", "boolean"),
				opt("denseHatch", "boolean"),
				opt("outsideTicks", "boolean"),
				opt("thickHatch", "boolean"),
				opt("xTicks", "boolean"),
				opt("yTicks", "boolean"),
				opt("hideGrid", "boolean"),
				opt("hideNumbers", "boolean"),
				opt("hideXAxis", "boolean"),
				opt("hideYAxis", "boolean"),
				opt("polar", "boolean"),
				req("ppu", "positive"),
				opt("ppuY", "positive"),
				opt("rotate", "number"),
				req("x0", "number"),
				req("xywh", "place"),
				req("y0", "number"),
			)},
			{Type: "chart", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				req("axisMax", "axisMax"),
				req("axisStep", "positive"),
				req("bars", "keyed:BARS_MAX:bar"),
				req("kind", "enum:chartKind"),
				req("labels", "keyed:LABELS_MAX:pieLabel"),
				opt("rotate", "number"),
				req("spokes", "keyed:SPOKES_MAX:spoke"),
				req("xywh", "place"),
			)},
			// One statistics data set per card. Histogram edges and frequencies
			// must change together, even across concurrent edits.
			{Type: "statistics", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				req("data", "statisticsData"),
				opt("rotate", "number"),
				req("xywh", "place"),
			)},
			{Type: "formula", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				req("latex", "upTo:LATEX_MAX"),
				opt("rotate", "number"),
				req("xywh", "place"),
			)},
			// A 3D solid card (Epo 2026-12-05, B1; 2026-12-06, C1 and parts by id): its
			// parts stacked face to face, each with its id and exactly its sizes, its
			// turn, its hidden edges and its keyed marks, naming parts and segments by
			// id, twice the marks a card keeps in all.
			{Type: "solid", Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: element(
				opt("depthScale", "depthScale"),
				opt("depthAngle", "depthAngle"),
				req("form", "solidForm"),
				req("hiddenEdges", "enum:hiddenEdges"),
				req("marks", "keyed:SOLID_MARKS_KEPT_MAX:solidMark"),
				req("pitch", "pitch"),
				opt("rotate", "number"),
				req("xywh", "place"),
				req("yaw", "number"),
			)},
			// AFFiNE's mind map: its topics and ideas are shapes it lays out.
			{Type: "mindmap", Boards: []string{Workspace}, Assets: noAssets, Picture: "refused", Card: "nothing", Keys: element(
				req("children", "mindmapChildren"),
				req("layoutType", "enum:layoutType"),
				req("style", "enum:mindmapStyle"),
			)},
		},
		Blocks: []Block{
			{Flavour: "affine:page", Parents: []string{}, Boards: both, Assets: noAssets, Picture: "nothing", Card: "nothing", Keys: block(
				opt("title", "text"),
			)},
			// The canvas's holder: BlockSuite's boxed map of element id to element.
			{Flavour: "affine:surface", Parents: []string{"affine:page"}, Boards: both, Assets: noAssets, Picture: "nothing", Card: "nothing", Keys: block(
				req("elements", "surfaceElements"),
			)},
			{Flavour: "affine:note", Parents: []string{"affine:page"}, Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: block(
				opt("background", "background"),
				opt("comments", "booleanMap"),
				opt("displayMode", "enum:noteDisplayMode"),
				opt("edgeless", "edgeless"),
				opt("hidden", "boolean"),
				opt("index", "string"),
				opt("lockedBySelf", "boolean"),
				opt("rotate", "number"),
				req("xywh", "place"),
			)},
			{Flavour: "affine:paragraph", Parents: []string{"affine:note", "affine:paragraph", "affine:list"}, Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: block(with(meta,
				opt("collapsed", "boolean"),
				opt("comments", "booleanMap"),
				opt("text", "text"),
				opt("textAlign", "enum:textAlign"),
				opt("type", "enum:paragraphType"),
			)...)},
			{Flavour: "affine:list", Parents: []string{"affine:note", "affine:paragraph", "affine:list"}, Boards: both, Assets: noAssets, Picture: "itself", Card: "sketch", Keys: block(with(meta,
				opt("checked", "boolean"),
				opt("collapsed", "boolean"),
				opt("comments", "booleanMap"),
				opt("order", "listOrder"),
				opt("text", "text"),
				opt("textAlign", "enum:textAlign"),
				opt("type", "enum:listType"),
			)...)},
			// Also under a paragraph, a list or an image: BlockSuite's paste into an
			// indented line and Tab nest one there.
			{Flavour: "affine:image", Parents: []string{"affine:surface", "affine:note", "affine:paragraph", "affine:list", "affine:image"}, Boards: both,
				// One of the 10 a board holds (Epo 2026-12-10, P8); the list card draws
				// a grey box, a note's sketch nothing.
				Assets: Assets{File: "picture", Counts: true}, Picture: "itself", Card: "sketch", Keys: block(with(meta,
					opt("caption", "string"),
					opt("comments", "booleanMap"),
					opt("height", "number"),
					opt("index", "string"),
					opt("lockedBySelf", "boolean"),
					opt("rotate", "number"),
					opt("size", "number"),
					opt("sourceId", "string"),
					opt("textAlign", "enum:textAlign"),
					opt("width", "number"),
					opt("xywh", "place"),
				)...)},
			// A picture that plays by itself: an animated emoji, or a KLIPY GIF by link.
			// A KLIPY GIF draws nothing on any kept picture (Epo 2026-12-10).
			{Flavour: "affine:embed-capy-picture", Parents: []string{"affine:surface"}, Boards: []string{Workspace},
				Assets: Assets{File: "outside"}, Picture: "refused", Card: "nothing", Keys: card("card:picture", "kind", "label", "ref")},
			// A link card (a YouTube video shows its poster) and a workspace quiz, set or
			// film.
			{Flavour: "affine:embed-capy-link", Parents: []string{"affine:surface"}, Boards: []string{Workspace},
				Assets: Assets{File: "outside"}, Picture: "refused", Card: "nothing", Keys: card("card:link", "url", "videoId")},
			{Flavour: "affine:embed-capy-material", Parents: []string{"affine:surface"}, Boards: []string{Workspace},
				Assets: Assets{File: "material"}, Picture: "refused", Card: "titled", Keys: card("card:material", "kind", "materialId", "title")},
		},
		Props: []Prop{
			{Flavour: "affine:image", Name: "model3d", Boards: []string{Workspace}},
			// A question's answer area (Canvas parts, Epo 2026-11-23): its top left in
			// board units as [x, y], its size fixed at 1,920 × 1,200. A board without
			// one has it at (0, 0).
			{Flavour: "affine:page", Name: "area", Boards: []string{Question}},
		},
		Defaults: map[string]map[string]any{
			"chart":      {"rotate": 0},
			"statistics": {"rotate": 0},
			"connector":  {"mode": 2, "roughness": 1.4, "stroke": "#929292", "strokeStyle": "solid", "strokeWidth": 4},
			"formula":    {"rotate": 0},
			"group":      {},
			"mindmap":    {"layoutType": 0, "style": 1},
			"plane": {
				"axisArrows": false, "borderless": false, "darkHatch": false, "denseHatch": false,
				"fit": false, "hideGrid": false, "hideNumbers": false, "hideXAxis": false, "hideYAxis": false,
				"outsideTicks": false, "polar": false, "rotate": 0, "thickHatch": false, "xTicks": false, "yTicks": false,
			},
			"shape": {
				"fillColor": "#fcd34d", "filled": false, "maxWidth": false, "padding": []any{10, 20},
				"radius": 0, "rotate": 0, "roughness": 1.4, "shadow": nil, "shapeStyle": "General",
				"shapeType": "rect", "strokeColor": "#fcd34d", "strokeStyle": "solid", "strokeWidth": 4,
				"textResizing": 1,
			},
			// SolidElementModel's own field defaults (boardSolid.ts).
			"solid": {"depthAngle": 45, "depthScale": 0, "hiddenEdges": "dashed", "pitch": 24, "rotate": 0, "yaw": -34},
			"text": {
				"color":      map[string]any{"dark": "#ffffff", "light": "#000000"},
				"fontFamily": "blocksuite:surface:Inter", "fontSize": 16, "fontStyle": "normal",
				"fontWeight": "400", "hasMaxWidth": false, "rotate": 0, "textAlign": "center",
			},
		},
		Enums: map[string][]any{
			// Ours: the board polygons a shape's marks are made on and a dragged
			// `polygon` comes from (shapeKinds.ts), and a solid's hidden edges.
			"boardPolygon": {
				"rect", "diamond", "triangle", "rightTriangle", "parallelogram",
				"trapezium", "pentagon", "hexagon",
			},
			"hiddenEdges":     {"dashed", "hidden", "shown"},
			"chartKind":       {"bar", "pie"},
			"connectorMode":   {0, 1, 2},
			"fontStyle":       {"italic", "normal"},
			"fontWeight":      {"700", "300", "500", "400", "600"},
			"labelAnchor":     {"bottom", "center", "top"},
			"layoutType":      {2, 1, 0},
			"listType":        {"bulleted", "numbered", "todo", "toggle"},
			"mindmapStyle":    {4, 1, 3, 2},
			"noteDisplayMode": {"both", "doc", "edgeless"},
			"noteShadow": {
				"--affine-note-shadow-box",
				"--affine-note-shadow-film",
				"--affine-note-shadow-float",
				"",
				"--affine-note-shadow-paper",
				"--affine-note-shadow-sticker",
			},
			"paragraphType": {"text", "quote", "h1", "h2", "h3", "h4", "h5", "h6"},
			"pointStyle":    {"Arrow", "Circle", "Diamond", "None", "Triangle"},
			"shapeStyle":    {"General", "Scribbled"},
			"shapeType": {
				"rect", "ellipse", "diamond", "triangle", "rightTriangle",
				"parallelogram", "trapezium", "pentagon", "hexagon", "polygon",
			},
			"strokeStyle":          {"dash", "none", "solid"},
			"connectorStrokeStyle": {"dash", "dot", "none", "solid"},
			"textAlign":            {"center", "left", "right"},
			"textResizing":         {0, 1},
			"textVerticalAlign":    {"bottom", "center", "top"},
		},
		Limits: map[string]int64{
			// A chart's label characters (bar and pie labels). A plane holds a graph,
			// whose limits are the question bounds (fieldlimits, QUESTION_GRAPH_*).
			"LABEL_LENGTH_MAX": 24,
			// A plane's graph elements, as every graph's (Epo 2026-11-16, D7).
			"ELEMENTS_MAX": fieldlimits.QuestionGraphElements,
			// A formula card's LaTeX, as a graph's formula.
			"LATEX_MAX": fieldlimits.QuestionGraphLatex,
			// A bar chart's bars and its axis top; a pie's lines and labels.
			"BARS_MAX": 24,
			// One typed statistics data set. Coordinates use up to three
			// decimal places, frequencies are whole counts.
			"EXAM_GRID_INTERVALS_MAX": 100,
			"EXAM_GRID_DIVISIONS_MAX": 10,
			"STATS_BINS_MAX":          24,
			"STATS_VALUE_MAX":         1_000_000,
			"STATS_ROWS_MAX":          16,
			"STATS_STEM_MAX":          6,
			"STATS_LEAVES_MAX":        32,
			"STATS_KEY_MAX":           48,
			"STATS_LABEL_MAX":         32,
			"AXIS_MAX":                1_000_000_000,
			"SPOKES_MAX":              60,
			"LABELS_MAX":              60,
			// A pie label's text size in pixels, as its frame's corners set it, as a
			// graph label's.
			"TEXT_SIZE_MIN": fieldlimits.QuestionGraphTextSizeMin,
			"TEXT_SIZE_MAX": fieldlimits.QuestionGraphTextSizeMax,
			// A solid card's sizes (its editor steps them by 0.5), its parts stacked
			// face to face, each with its id, its added names, points, segments,
			// angles and lengths, and their text. The editor stops at SOLID_MARKS_MAX
			// marks in view and SOLID_PARTS_MAX times that kept in all (those hidden
			// with other kinds among them); the board takes twice that kept: up to
			// 256 marks of about 0.2 KB, 0.45 KB at most as the editor makes them, so
			// about 110 KB a card; with 128-character ids the rules allow 0.9 KB a
			// mark, about 240 KB a card.
			"SOLID_SIZE_MIN":         1,
			"SOLID_SIZE_MAX":         20,
			"SOLID_PARTS_MAX":        4,
			"SOLID_VERTICES_MAX":     24,
			"SOLID_FACES_MAX":        24,
			"SOLID_FACE_CORNERS_MAX": 8,
			"SOLID_EDGES_MAX":        48,
			"SOLID_MARKS_MAX":        32,
			"SOLID_TEXT_MAX":         16,
			// The most parts a mark stands on (an angle's three points), a net's
			// opening in whole percent from 1, and a moved label's reach in
			// drawing pixels each way.
			"SOLID_MARK_PARTS_MAX": 3,
			"SOLID_NET_OPEN_MAX":   100,
			"LABEL_OFFSET_MAX":     fieldlimits.QuestionGraphLabelOffset,
			// SOLID_PARTS_MAX × SOLID_MARKS_MAX (form.ts SOLID_MARKS_KEPT_MAX).
			"SOLID_MARKS_KEPT_MAX": 4 * 32,
			// A Shapes polygon with its own corners (a regular polygon, a shape whose
			// corner was dragged): how many it has, each a share of its box.
			"SHAPE_CORNERS_MIN": 3,
			"SHAPE_CORNERS_MAX": 12,
			// A shape's marks of one shape type, as a plane's graph elements.
			"SHAPE_MARKS_MAX": fieldlimits.QuestionGraphElements,
			// The numbers a board holds, as the editor makes them (Epo 2026-12-12;
			// Ranges, picture::bounds, serverDrawn.ts): the
			// line widths of shapes, connectors and pens (BlockSuite's LineWidth,
			// model/src/consts/line.ts) and of highlighters; a rect's corner radius
			// in pixels (the editor writes 0 or a share of 0.1; agents pixels); a
			// plane's zoom either way (graph/view.ts); an element's side, as a
			// resize stops (BlockSuite's
			// interactivity manager, 5e6); a chart's numbered lines (boardChart.ts
			// axisAbove); all in Ranges. The blocks a note holds and a numbered
			// item's order, which the editor leaves open, bound only boards the
			// server draws (Epo 2026-12-12).
			//
			// NUMBER_MAX is the overflow guard (Epo 2026-12-12): every number any
			// element or block holds, on every canvas, is within it either way.
			// Times the largest zoom (PLANE_ZOOM_MAX) it stays within 1e18, whose
			// square f32 still holds (3.4e38), so no product or square in the
			// drawing maths turns infinite; it is far above anything the editor
			// makes (sides of 5e6, chart axes of AXIS_MAX). tiny-skia's fixed point
			// panics from about 1e9 device pixels, below the guard: the renderer
			// clips huge geometry, and the draw's child contains what it misses.
			"NUMBER_MAX":            NumberMax,
			"LINE_WIDTH_MIN":        2,
			"LINE_WIDTH_MAX":        12,
			"HIGHLIGHTER_WIDTH_MIN": 10,
			"HIGHLIGHTER_WIDTH_MAX": 30,
			"RADIUS_MAX":            1000,
			"PLANE_ZOOM_MAX":        1_000_000,
			"NOTE_BLOCKS_MAX":       100,
			"NOTE_DEPTH_MAX":        64,
			"LIST_ORDER_MAX":        9999,
			"ELEMENT_SIDE_MAX":      5_000_000,
			"AXIS_LINES_MAX":        100,
			// A picture's label (an emoji, a GIF's title) and its link.
			"PICTURE_LABEL_MAX": 120,
			"PICTURE_REF_MAX":   2048,
			// A link card's address, and a material card's title (a material's own).
			"LINK_URL_MAX":    2048,
			"CARD_TITLE_MAX":  fieldlimits.MaterialTitle,
			"MATERIAL_ID_MAX": 64,
			// A canvas room's live Yjs state, history included (the answer board's
			// saved bytes are DRAWING_BOARD_MAX in the question bounds).
			"CANVAS_BOARD_MAX": fieldlimits.CanvasBoardBytes,
			// The levels a stored board's JSON nests at most, which Go checks
			// and collab's question route parses (fieldlimits.DrawingBoardDepth).
			"BOARD_JSON_DEPTH_MAX": fieldlimits.DrawingBoardDepth,
			// A single frame for the editor, agent bounds and server picture.
			"ANSWER_AREA_WIDTH":     AnswerAreaWidth,
			"ANSWER_AREA_HEIGHT":    AnswerAreaHeight,
			"MARKING_IMAGE_SIDE":    1568,
			"QUESTION_FADE_PERCENT": 25,
			// A picture on an answer board or a question's canvas after
			// compression, and how many a board holds (Epo 2026-12-10, P8; the
			// workspace canvas's are editor assets, under the plan's image cap).
			"BOARD_IMAGE_MAX":        fieldlimits.BoardPictureBytes,
			"BOARD_IMAGES_MAX":       fieldlimits.BoardPictures,
			"BOARD_IMAGES_BYTES_MAX": fieldlimits.BoardPicturesBytes,
			// The long side every picture on a board is fitted within (the
			// browser's fitImage, the gateway's imagecheck), which the picture
			// renderer's decode keeps to.
			"IMAGE_MAX_SIDE": imagecheck.MaxSide,
			// The most a board's picture the server draws may be, which the
			// picture renderer refuses past and Go reads it within.
			"DRAWN_PICTURE_MAX": fieldlimits.DrawnPictureBytes,
		},
		Emoji: []string{
			"1f600", "1f602", "1f923", "1f60a", "1f60d", "1f929", "1f973", "1f60e",
			"1f913", "1f914", "1f9d0", "1f62e", "1f631", "1f62d", "1f622", "1f644",
			"1f971", "1f634", "1fae1", "1f917", "1fae0", "1f92f", "1f44d", "1f44e",
			"1f44f", "1f64c", "1f64f", "1f4aa", "1f44b", "2764_fe0f", "1f525", "1f4af",
			"2728", "2b50", "1f389", "2705", "274c", "1f4a1", "1f9e0", "1f4da",
			"1f3af", "1f680", "1f3c6", "1f947", "23f0", "1f4c8", "1f440", "1f308",
		},
		AngleScales: []float64{0.5, 1, 1.5, 2, 3},
	}
	c.Ranges = ranges(c.Limits, c.Defaults)
	return c
}
