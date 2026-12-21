package mcpserver

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"slices"
	"strconv"
	"strings"
	"text/template"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/boardcatalog"
	"github.com/samyung0/capy-notebook/server/internal/embeds"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

// get_guide's topics (Epo 2026-12-05, "a new tool for getting the docs on
// notes/the app/uploading/etc processes where we can give a better
// description rather than fitting everything in the fetch tool"): one
// markdown file each under guides/, the limits filled in from the code that
// enforces them, and the canvas pages' keys, enums and defaults from the
// board catalog (canvasGuideData).
//
//go:embed guides/*.md
var guideFiles embed.FS

var guides = func() map[string]string {
	data := map[string]any{
		"EditCommands":  agenttools.MCPEditCommandsMax,
		"HTMLRules":     embeds.RulesOf("html_embed"),
		"HTMLCount":     embeds.HTMLEmbedMaxCount,
		"HTMLCaption":   embeds.BlockCaptionMax,
		"ImageSide":     imagecheck.MaxSide,
		"ModelKiB":      imagecheck.MaxModel / 1024,
		"ModelFooter":   imagecheck.ModelFooter,
		"SourcePixels":  fmt.Sprintf("%d million", imagecheck.SourceMaxPixels/1_000_000),
		"QuizParts":     fieldlimits.QuizParts,
		"QuestionParts": fieldlimits.QuizQuestionParts,
		"Markscheme":    fieldlimits.QuizMarkscheme,
		"Canvases":      fieldlimits.QuestionCanvases,
		"CardFront":     fieldlimits.CardFront,
		"CardBack":      fieldlimits.CardBack,
		"CardCount":     fieldlimits.CardCount,
		"TableColumns":  embeds.TableViewColumnsMax,
		"TableOptions":  embeds.TableViewOptionsMax,
		"TableRows":     embeds.TableViewRowsMax,
		"TableCell":     embeds.TableViewCellMax,
		"TableNumber":   fmt.Sprintf("10^%d", int(math.Round(math.Log10(embeds.TableViewNumberMax)))),
		"TableViews":    embeds.TableViewViewsMax,
		"TableID":       embeds.TableViewIDMax,
		"TableName":     embeds.TableViewNameMax,
		"TableCount":    embeds.TableViewMaxCount,
		"GraphMinSide":  fieldlimits.QuestionGraphDimensionMin,
		"GraphMaxSide":  fieldlimits.QuestionGraphDimensionMax,
		"Description":   fieldlimits.QuestionDescription,
		"GraphElements": fieldlimits.QuestionGraphElements,
		"GraphID":       fieldlimits.QuestionID,
		"GraphFormula":  fieldlimits.QuestionGraphExpression,
		"GraphName":     fieldlimits.QuestionGraphName,
		"GraphPolygon":  fieldlimits.QuestionGraphPolygon,
		"GraphLabel":    fieldlimits.QuestionGraphLabel,
		"GraphLatex":    fieldlimits.QuestionGraphLatex,
		"GraphPath":     fieldlimits.QuestionGraphPath,
		"TextMin":       fieldlimits.QuestionGraphTextSizeMin,
		"TextMax":       fieldlimits.QuestionGraphTextSizeMax,
	}
	maps.Copy(data, canvasGuideData(boardcatalog.Get()))
	out := map[string]string{}
	for _, topic := range agenttools.MCPGuideTopics {
		page := template.Must(template.New(topic).Option("missingkey=error").ParseFS(guideFiles, "guides/"+topic+".md"))
		var buf bytes.Buffer
		if err := page.ExecuteTemplate(&buf, topic+".md", data); err != nil {
			panic(err)
		}
		out[topic] = buf.String()
	}
	return out
}()

type getGuideIn struct {
	Topic string `json:"topic"`
}

type getGuideOut struct {
	Topic string `json:"topic"`
	Guide string `json:"guide"`
}

func (t *tools) getGuide(_ context.Context, _ *call, in getGuideIn) (getGuideOut, error) {
	guide, ok := guides[in.Topic]
	if !ok {
		return getGuideOut{}, refusal("topic is one of " + strings.Join(agenttools.MCPGuideTopics, ", "))
	}
	return getGuideOut{Topic: in.Topic, Guide: guide}, nil
}

// canvasGuideData is what the canvas pages read from the board catalog, so
// they say what collab's writer checks (todo-canvas-mcp.md §6.6):
//
//   - Keys: each record type's keys as an agent writes them, on one line, each
//     with its value and the default an add fills in; a key the catalog
//     requires, with no default and not one Capy fills in, is marked
//     required. The box (x, y, w, h),
//     locked and the keys Capy derives (a link's videoId, a picture's label, a
//     material card's title) are left out: the canvas page explains them.
//   - Enum: each enum's values; Default: each element type's defaults as
//     JSON; Limit: each limit; Emoji: the picture emoji's codes, each with
//     its character.
//
// A value name with no wording here panics, so a key the catalog gains cannot
// reach the pages unexplained.
func canvasGuideData(c boardcatalog.Catalog) map[string]any {
	limit := map[string]string{}
	for name, n := range c.Limits {
		limit[name] = thousands(n)
	}
	enum := map[string]string{}
	for name, values := range c.Enums {
		enum[name] = enumValues(values)
	}
	defaults := map[string]map[string]string{}
	for kind, keys := range c.Defaults {
		defaults[kind] = map[string]string{}
		for name, value := range keys {
			defaults[kind][name] = jsonText(value)
		}
	}
	keys := map[string]string{}
	for _, element := range c.Elements {
		if slices.Contains(element.Boards, boardcatalog.Workspace) && element.Type != "brush" && element.Type != "highlighter" {
			keys[element.Type] = keyLine(c, element.Type, element.Keys)
		}
	}
	for _, block := range c.Blocks {
		if record, ok := canvasBlocks[block.Flavour]; ok {
			keys[record] = keyLine(c, record, block.Keys)
		}
	}
	keys["note"] += ", `blocks` (list of blocks)"
	held, refused := questionKinds(c)
	codes := make([]string, len(c.Emoji))
	for i, code := range c.Emoji {
		codes[i] = "`" + code + "` " + emojiText(code)
	}
	return map[string]any{
		"Keys": keys, "Enum": enum, "Default": defaults, "Limit": limit,
		"Emoji":         strings.Join(codes, ", "),
		"AngleScales":   boardcatalog.AngleScalesText(),
		"PicturesTotal": fmt.Sprintf("%d MiB", c.Limits["BOARD_IMAGES_BYTES_MAX"]>>20),
		"BoardMax":      fmt.Sprintf("%d MiB", c.Limits["CANVAS_BOARD_MAX"]>>20),
		"OpsMax":        agenttools.MCPCanvasOpsMax,
		// The question-canvases page: what a question's canvas holds.
		"QuestionHeld": held, "QuestionRefused": refused, "DrawingsMax": drawingsMax,
	}
}

// questionKinds are the record types a question's canvas holds and the
// workspace canvas's types it refuses, as the board catalog boards them.
// Freehand strokes are people's alone on both.
func questionKinds(c boardcatalog.Catalog) (held, refused string) {
	var in, out []string
	sort := func(kind string, boards []string) {
		switch {
		case kind == "brush" || kind == "highlighter" || !slices.Contains(boards, boardcatalog.Workspace):
		case slices.Contains(boards, boardcatalog.Question):
			in = append(in, kind)
		default:
			out = append(out, kind)
		}
	}
	for _, element := range c.Elements {
		sort(element.Type, element.Boards)
	}
	for _, block := range c.Blocks {
		if record, ok := canvasBlocks[block.Flavour]; ok {
			sort(record, block.Boards)
		}
	}
	slices.Sort(in)
	slices.Sort(out)
	return listed(in, "and"), listed(out, "or")
}

// listed joins words as prose: "a, b and c".
func listed(words []string, last string) string {
	if len(words) < 2 {
		return strings.Join(words, "")
	}
	return strings.Join(words[:len(words)-1], ", ") + " " + last + " " + words[len(words)-1]
}

// emojiText is an emoji code's character: its code points in hex, joined by
// underscores.
func emojiText(code string) string {
	var out []rune
	for part := range strings.SplitSeq(code, "_") {
		point, err := strconv.ParseUint(part, 16, 32)
		if err != nil {
			panic("mcpserver: emoji code " + code)
		}
		out = append(out, rune(point))
	}
	return string(out)
}

// canvasBlocks are the blocks that stand on a canvas, by their record type.
var canvasBlocks = map[string]string{
	"affine:note": "note", "affine:image": "image", "affine:embed-capy-material": "material",
	"affine:embed-capy-link": "link", "affine:embed-capy-picture": "picture",
}

// unwritten are the stored keys a record never writes, or shows another way;
// derived the keys Capy derives on a record of that type, never written;
// filled the required keys Capy fills in when a record leaves them out
// (record.key, or a key of every type).
var (
	unwritten = []string{"id", "type", "index", "seed", "comments", "xywh", "lockedBySelf", "points"}
	derived   = map[string]string{"link": "videoId", "picture": "label", "material": "title"}
	filled    = []string{"rotate", "material.kind", "solid.marks"}
)

// keyLine is a record type's keys as its guide lists them.
func keyLine(c boardcatalog.Catalog, record string, keys []boardcatalog.Key) string {
	var out []string
	hidden := ""
	for _, key := range keys {
		name := strings.TrimPrefix(key.Name, "prop:")
		if strings.HasPrefix(name, "sys:") || strings.HasPrefix(name, "meta:") ||
			slices.Contains(unwritten, name) || derived[record] == name {
			continue
		}
		switch {
		case record == "image" && name == "sourceId":
			name = "asset"
		case record == "mindmap" && name == "children":
			name = "nodes"
		}
		about := []string{valueWords(c, key.Value)}
		def, defaulted := c.Defaults[record][key.Name]
		switch {
		case defaulted:
			about = append(about, "default `"+jsonText(def)+"`")
		case key.Required && !slices.Contains(filled, name) && !slices.Contains(filled, record+"."+name):
			about = append([]string{"required"}, about...)
		}
		line := "`" + name + "` (" + strings.Join(about, ", ") + ")"
		if name == "hidden" {
			// Every element's, so last.
			hidden = line
			continue
		}
		out = append(out, line)
	}
	if hidden != "" {
		out = append(out, hidden)
	}
	return strings.Join(out, ", ")
}

// valueWords says what a key's value rule takes.
func valueWords(c boardcatalog.Catalog, value string) string {
	if name, ok := strings.CutPrefix(value, "enum:"); ok {
		return enumValues(c.Enums[name])
	}
	if name, ok := strings.CutPrefix(value, "upTo:"); ok {
		return "string of up to " + thousands(c.Limits[name]) + " characters"
	}
	if rest, ok := strings.CutPrefix(value, "keyed:"); ok {
		name, _, _ := strings.Cut(rest, ":")
		return "list of up to " + thousands(c.Limits[name])
	}
	switch value {
	case "string", "card:link", "card:material", "card:picture":
		return "string"
	case "number":
		return "number"
	case "positive":
		return "number above 0"
	case "boolean":
		return "true or false"
	case "colour", "background":
		return "colour"
	case "pair":
		return "[number, number]"
	case "box":
		return "[x, y, w, h]"
	case "maxWidth":
		return "false or a number"
	case "axisMax":
		return "number above 0, at most " + thousands(c.Limits["AXIS_MAX"])
	case "text":
		return "text"
	case "connection":
		return "end"
	case "shadow":
		return "{blur, offsetX, offsetY, color} or null"
	case "labelStyle", "labelOffset", "labelConstraints", "edgeless":
		return "object"
	case "groupChildren":
		return "list of ids"
	case "mindmapChildren":
		return "list of nodes"
	case "polygonCorners":
		return fmt.Sprintf("list of %d to %d [x, y] corners, each a share of the box", c.Limits["SHAPE_CORNERS_MIN"], c.Limits["SHAPE_CORNERS_MAX"])
	case "marksFrame":
		return "[middle x, middle y, width, height], shares of the box"
	case "statisticsData":
		return "a blank exam grid, box plot, histogram, frequency polygon, cumulative frequency curve or stem-and-leaf diagram"
	case "solidForm":
		return "list of parts"
	case "depthScale":
		return "0 (orthographic) to 1 (full oblique depth)"
	case "depthAngle":
		return "receding direction in degrees from -180 to 180 (default 45)"
	case "pitch":
		return "number from -89.9 to 89.9"
	}
	panic("mcpserver: the canvas guide has no words for value " + value)
}

// enumValues lists an enum's values, numbers (font weights included) in
// order and words as BlockSuite lists them.
func enumValues(values []any) string {
	number := func(v any) (int, bool) {
		if text, ok := v.(string); ok {
			n, err := strconv.Atoi(text)
			return n, err == nil
		}
		n, ok := v.(int)
		return n, ok
	}
	sorted := slices.Clone(values)
	slices.SortStableFunc(sorted, func(a, b any) int {
		x, xNumber := number(a)
		y, yNumber := number(b)
		if xNumber && yNumber {
			return x - y
		}
		return 0
	})
	out := make([]string, len(sorted))
	for i, value := range sorted {
		out[i] = jsonText(value)
	}
	return strings.Join(out, " | ")
}

func jsonText(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(raw)
}

// thousands writes n with commas from 10,000 up.
func thousands(n int64) string {
	text := fmt.Sprint(n)
	if n < 10_000 {
		return text
	}
	var out []byte
	for i, digit := range []byte(text) {
		if i > 0 && (len(text)-i)%3 == 0 {
			out = append(out, ',')
		}
		out = append(out, digit)
	}
	return string(out)
}
