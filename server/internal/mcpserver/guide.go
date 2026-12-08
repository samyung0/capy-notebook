package mcpserver

import (
	"bytes"
	"context"
	"embed"
	"fmt"
	"math"
	"text/template"

	"github.com/samyung0/capy-notebook/server/internal/agenttools"
	"github.com/samyung0/capy-notebook/server/internal/embeds"
	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
)

// get_guide's topics (Epo 2026-12-05, "a new tool for getting the docs on
// notes/the app/uploading/etc processes where we can give a better
// description rather than fitting everything in the fetch tool"): one
// markdown file each under guides/, the limits filled in from the code that
// enforces them.
//
//go:embed guides/*.md
var guideFiles embed.FS

var guides = func() map[string]string {
	limits := map[string]any{
		"EditCommands":  agenttools.MCPEditCommandsMax,
		"ImageSide":     imagecheck.MaxSide,
		"SourcePixels":  fmt.Sprintf("%d million", imagecheck.SourceMaxPixels/1_000_000),
		"QuizParts":     fieldlimits.QuizParts,
		"QuestionParts": fieldlimits.QuizQuestionParts,
		"Markscheme":    fieldlimits.QuizMarkscheme,
		"Canvases":      fieldlimits.QuestionCanvases,
		"CardFront":     fieldlimits.CardFront,
		"CardBack":      fieldlimits.CardBack,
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
	out := map[string]string{}
	for _, topic := range agenttools.MCPGuideTopics {
		page := template.Must(template.New(topic).Option("missingkey=error").ParseFS(guideFiles, "guides/"+topic+".md"))
		var buf bytes.Buffer
		if err := page.ExecuteTemplate(&buf, topic+".md", limits); err != nil {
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
		return getGuideOut{}, refusal("topic is one of notes, quizzes, flashcards or uploads")
	}
	return getGuideOut{Topic: in.Topic, Guide: guide}, nil
}
