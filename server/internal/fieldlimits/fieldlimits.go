// Package fieldlimits is the single source of truth for user-visible text
// lengths. Request schemas derive from these constants through the named
// types in httpapi/apimodel, Postgres CHECK constraints repeat them as
// literals in migrations/0001_init.sql and TestColumnLimits asserts the two
// agree, and cmd/openapi renders selected limits for TypeScript and Python.
package fieldlimits

import (
	"path/filepath"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Limits count runes, matching huma's maxLength and Postgres char_length.
const (
	WorkspaceName        = 80
	WorkspaceDescription = 500
	// An item bank's name and description follow a workspace's (Epo
	// 2026-12-03).
	ItemBankName        = WorkspaceName
	ItemBankDescription = WorkspaceDescription
	// WorkspaceTags is a workspace's tag count (CreateWorkspaceReq's
	// maxItems), a count rather than characters.
	WorkspaceTags = 5
	TopicName     = 60
	// TopicDescription is a topic's optional one line on what it covers.
	TopicDescription    = 200
	FileName            = 120
	MaterialTitle       = FileName
	MaterialDescription = WorkspaceDescription
	AssignmentTitle     = 120
	// AssignmentPoints is the most a graded Assignment is out of (Epo
	// 2026-11-14), a number rather than characters; a grade is 0 to its points.
	AssignmentPoints = 1_000
	// An agent-made material's or file's made-from line: at most
	// MaterialSources entries of at most MaterialSource characters.
	MaterialSources   = 20
	MaterialSource    = 200
	ConversationTitle = 60
	ChatMessage       = 5_000
	// VoiceInputSeconds is the longest chat voice recording, in seconds
	// rather than characters (Epo 2026-10-23); its transcript stays well
	// under ChatMessage.
	VoiceInputSeconds = 120
	// Comment bounds the plain text of one note comment.
	Comment       = 3_000
	EventTitle    = 60
	EventLocation = 100
	TaskTitle     = 80
	LabelName     = 35
	TagValue      = 35
	// BankQuestionTags is an item bank question's tag count (its request's
	// maxItems), a count rather than characters.
	BankQuestionTags = 10
	// BankQuestionIDs is the most bank questions one request names (Copy to
	// bank, Move): the largest plan's questions per bank, which
	// planlimits.Load holds to it.
	BankQuestionIDs   = 2_000
	Email             = 254
	UserName          = 60
	PDFAnnotationText = 2_000
	QuestionCount     = 200
	QuestionID        = 128
	QuestionParts     = 26
	QuestionBlocks    = 40
	// QuestionImages caps a question's images, its stem, groups and parts
	// (not solutions): each goes to the grader with the part (Epo 2026-11-23,
	// 4 from 5). A drawn canvas is no image: QuestionCanvases caps those.
	QuestionImages = 4
	// QuestionCanvases caps a question's canvases (Epo 2026-11-23): its canvas
	// blocks in the stem, groups and parts and its drawn sample answers.
	QuestionCanvases = 4
	// QuestionText bounds each of a question's texts: a text block, a table
	// cell, an option or answer, a solution, a lead-in, the bank's figure
	// descriptions (Epo 2026-12-11, 4,000 from 12,000).
	QuestionText     = 4_000
	QuestionMetadata = 1_000
	// QuestionDescription bounds an image's or graph's description outside
	// the bank (quizzes and notes); bank questions take QuestionText.
	QuestionDescription  = 500
	QuestionAnswers      = 100
	QuestionMarkscheme   = 20
	QuestionMarkItem     = 1_000
	QuestionMarks        = 20
	QuestionUnit         = 100
	QuestionTableRows    = 30
	QuestionTableColumns = 10
	QuestionChartLabels  = 50
	QuestionChartSeries  = 6
	// A chart's title and axis titles, each series name and category label,
	// and each value's magnitude (Epo 2026-10-17).
	QuestionChartTitle      = 100
	QuestionChartSeriesName = 60
	QuestionChartLabel      = 60
	QuestionChartValue      = 1_000_000_000_000
	// A graph's elements on every surface: quiz and note graphs and the
	// canvas plane (Epo 2026-11-16, D7). Every graph limit lives here; the
	// board catalog reads the ones its cards share.
	QuestionGraphElements = 100
	// A formula row's LaTeX as typed (Epo 2026-11-18, "1000 seems enough").
	QuestionGraphExpression = 1_000
	QuestionGraphPolygon    = 12
	// A graph's label text (wrapped on the board) and its point names and
	// angle labels (Epo 2026-10-17).
	QuestionGraphLabel = 60
	QuestionGraphName  = 20
	// Points in a stroke (polyline) or a curve, a formula's LaTeX (a formula
	// card's too), and a label's or formula's text size in pixels as a frame's
	// corners set it (the canvas plane's, Epo 2026-11-13).
	QuestionGraphPath        = 100
	QuestionGraphLatex       = 2_000
	QuestionGraphTextSizeMin = 8
	QuestionGraphTextSizeMax = 96
	// How far a label may be moved from its automatic place, in drawing
	// pixels each way (a graph's and a solid's).
	QuestionGraphLabelOffset = 512
	// A graph's width and height in pixels: its text is drawn at 12px, so a
	// larger board shrinks it past reading in a note column; 120 keeps short
	// box plots (Epo 2026-10-17).
	QuestionGraphDimensionMin = 120
	QuestionGraphDimensionMax = 1_200
	// A plot block: curves of [x, y] points, and reference lines and
	// labelled points, each list at most QuestionPlotMarks long.
	QuestionPlotSeries = 4
	QuestionPlotPoints = 60
	QuestionPlotMarks  = 8
	// A plot's title, axis titles and unit, and each series name and line or
	// mark label, bounded as a chart's (Epo 2026-10-17).
	QuestionPlotTitle      = QuestionChartTitle
	QuestionPlotLabel      = QuestionChartSeriesName
	QuestionImageDimension = 10_000
	QuestionAssetURL       = 4_096
	// User quizzes (not the question bank) are bounded tighter: 150 parts,
	// so a whole past paper fits one quiz, 120 multiple-choice questions
	// included (Epo 2026-11-08; 100 from 2026-11-03, 20 before), each with at
	// most 5 marking items.
	QuizParts         = 150
	QuizQuestionParts = 7
	QuizOpenParts     = 100
	QuizMarkscheme    = 5
	QuizOpenAnswer    = 5_000
	// QuestionTopics is how many topics of its own a question carries, a
	// count (Epo 2026-11-15, todo-question-topics.md).
	QuestionTopics = 5
	// A Make a quiz run reads at most ExtractionPaperFiles question files and
	// ExtractionAnswerFiles answer files (Epo 2026-11-05), and at most ExtractionPages
	// picked pages across them (Epo 2026-11-21, down from 40): one call carries every
	// page image, and Cloudflare refuses one over 32. Each saved question costs
	// ExtractionQuestionCredits.
	ExtractionPages           = 30
	ExtractionPaperFiles      = 5
	ExtractionAnswerFiles     = 3
	ExtractionQuestionCredits = 4
	// A generated quiz reads at most GenerateFiles picked files, as many as a
	// Make a quiz question paper (Epo 2026-11-14). apimodel.GenerateReq's
	// maxItems repeats it.
	GenerateFiles = 5
	// A Generate run reads at most GenerateScopeFiles indexed items of its
	// scope, files then notes in topic order (Epo 2026-11-21); the dialog says
	// so past it.
	GenerateScopeFiles = 20
	// GenerateInstructions bounds the optional instructions a Generate run
	// sends the model as the user's own words, in characters (Epo 2026-11-21).
	GenerateInstructions = 1_000
	// A saved board and its marking image, each at most this many bytes (Epo
	// 2026-11-06: 250 KB and 300 KB; the board 400 KB since 2026-11-23, as a
	// student's canvas answer holds the teacher's canvas too; 525 KiB since
	// 2026-12-12, counted on its board JSON's compact bytes, as a pen stroke's
	// points are base64 there and long strokes come out 1.26–1.31× their Yjs
	// size, so every board that saved as a Yjs update still saves), the image
	// at most DrawingImageSide px on its longer side, as the browser makes it
	// (Epo 2026-11-06, "go with 1568px").
	DrawingBoardBytes = 525 << 10
	DrawingImageBytes = 300 << 10
	DrawingImageSide  = 1_568
	// The most levels a board's JSON nests, its objects and lists: collab's
	// JSON parser (serde_json) reads 127, and its question request wraps the
	// board in one, so every board Go stores is one collab reads (the board
	// catalog's BOARD_JSON_DEPTH_MAX). A board this deep holds Yjs types 62
	// levels deep at most, within collab's 64.
	DrawingBoardDepth = 126
	// A question canvas's or drawn sample answer's picture the server drew
	// (collab's picture renderer, todo-canvas-picture-renderer.md): lossless
	// WebP up to 400 KiB, lossy at 0.75 past it, refused past this (Epo
	// 2026-12-11). A browser's upload of Done's picture stays within
	// DrawingImageBytes; every read of a stored canvas picture takes this.
	DrawnPictureBytes = 1 << 20
	// A picture pasted on a drawing answer's board or a question's canvas,
	// after the browser's compression, and how many a board holds (Epo
	// 2026-11-09; question canvases too since 2026-12-10, P8).
	BoardPictureBytes  = 1 << 20
	BoardPictures      = 16
	BoardPicturesBytes = 10 << 20
	// A paper's or hand-in's files, the same on every plan (Epo 2026-11-25): at
	// most SubmissionFiles, each within SubmissionFileBytes, together within
	// SubmissionBytes. Stored past compression, charged to no one.
	SubmissionFiles     = 10
	SubmissionFileBytes = 10 << 20
	SubmissionBytes     = 30 << 20
	// A Word submission's PDF copy that staff mark (mock
	// B6H1Z7o4byVFBVyCRSUK3B C1): the browser's JPEG pages, at most what a
	// whole submission may hold. Charged to no one.
	SubmissionCopyBytes = SubmissionBytes
	// A canvas room's live Yjs state in bytes, history included (Epo
	// 2026-11-18, "for cap 4MiB sure", after the growth bench: about 10 hours
	// of mixed drawing, its points then number arrays). With a stroke's points
	// binary (2026-11-24) it holds about 6,500 pen strokes of 41 points,
	// computed from bench/collaboration/reports/2026-11-24-binary-pen-points.md
	// (6,000 took 3.87 MB). It equals the largest sync message the
	// collaboration server takes.
	CanvasBoardBytes = 4 << 20
	// A flashcard's front and back (human/frontend/plate-editor.md for the
	// back); the collaboration server reads them from the embed catalog.
	CardFront = 200
	CardBack  = 1_000
	// CardCount is the most cards a flashcard set holds, a count (Epo
	// 2026-12-11, "lower to 500"; before it only the document caps bound a
	// set, about 1,800 cards).
	CardCount = 500
	// An MCP connection's OAuth client id (a metadata document URL or the id
	// Clerk issued), and the name and logo URL from the client's metadata
	// (migration 0204).
	MCPClientID   = 2_048
	MCPClientName = 200
	MCPClientLogo = 2_048
	// The item an MCP call named or made in its activity row (migration 0205).
	MCPActivityItem = 200
	// An agent's send_feedback message (Epo 2026-12-03, migration 0210).
	MCPFeedback = 5_000
)

// QuestionBounds is exported into frontend and pipeline contracts; the
// collaboration server reads them from the embed catalog (internal/embeds).
var QuestionBounds = map[string]int{
	"QUESTION_COUNT_MAX":              QuestionCount,
	"DRAWING_BOARD_MAX":               DrawingBoardBytes,
	"DRAWING_IMAGE_MAX":               DrawingImageBytes,
	"DRAWING_IMAGE_SIDE_MAX":          DrawingImageSide,
	"SUBMISSION_FILES_MAX":            SubmissionFiles,
	"SUBMISSION_FILE_MAX":             SubmissionFileBytes,
	"SUBMISSION_BYTES_MAX":            SubmissionBytes,
	"SUBMISSION_COPY_MAX":             SubmissionCopyBytes,
	"QUESTION_ID_MAX":                 QuestionID,
	"QUESTION_PARTS_MAX":              QuestionParts,
	"QUESTION_BLOCKS_MAX":             QuestionBlocks,
	"QUESTION_IMAGES_MAX":             QuestionImages,
	"QUESTION_CANVASES_MAX":           QuestionCanvases,
	"QUESTION_TEXT_MAX":               QuestionText,
	"QUESTION_METADATA_MAX":           QuestionMetadata,
	"QUESTION_DESCRIPTION_MAX":        QuestionDescription,
	"QUESTION_ANSWERS_MAX":            QuestionAnswers,
	"QUESTION_MARKSCHEME_MAX":         QuestionMarkscheme,
	"QUESTION_MARK_ITEM_MAX":          QuestionMarkItem,
	"QUESTION_MARKS_MAX":              QuestionMarks,
	"QUESTION_UNIT_MAX":               QuestionUnit,
	"QUESTION_TABLE_ROWS_MAX":         QuestionTableRows,
	"QUESTION_TABLE_COLUMNS_MAX":      QuestionTableColumns,
	"QUESTION_CHART_LABELS_MAX":       QuestionChartLabels,
	"QUESTION_CHART_SERIES_MAX":       QuestionChartSeries,
	"QUESTION_CHART_TITLE_MAX":        QuestionChartTitle,
	"QUESTION_CHART_SERIES_NAME_MAX":  QuestionChartSeriesName,
	"QUESTION_CHART_LABEL_MAX":        QuestionChartLabel,
	"QUESTION_CHART_VALUE_MAX":        QuestionChartValue,
	"QUESTION_GRAPH_ELEMENTS_MAX":     QuestionGraphElements,
	"QUESTION_GRAPH_EXPRESSION_MAX":   QuestionGraphExpression,
	"QUESTION_GRAPH_POLYGON_MAX":      QuestionGraphPolygon,
	"QUESTION_GRAPH_LABEL_MAX":        QuestionGraphLabel,
	"QUESTION_GRAPH_NAME_MAX":         QuestionGraphName,
	"QUESTION_GRAPH_PATH_MAX":         QuestionGraphPath,
	"QUESTION_GRAPH_LATEX_MAX":        QuestionGraphLatex,
	"QUESTION_GRAPH_TEXT_SIZE_MIN":    QuestionGraphTextSizeMin,
	"QUESTION_GRAPH_TEXT_SIZE_MAX":    QuestionGraphTextSizeMax,
	"QUESTION_GRAPH_LABEL_OFFSET_MAX": QuestionGraphLabelOffset,
	"QUESTION_GRAPH_DIMENSION_MIN":    QuestionGraphDimensionMin,
	"QUESTION_GRAPH_DIMENSION_MAX":    QuestionGraphDimensionMax,
	"QUESTION_PLOT_SERIES_MAX":        QuestionPlotSeries,
	"QUESTION_PLOT_POINTS_MAX":        QuestionPlotPoints,
	"QUESTION_PLOT_MARKS_MAX":         QuestionPlotMarks,
	"QUESTION_PLOT_TITLE_MAX":         QuestionPlotTitle,
	"QUESTION_PLOT_LABEL_MAX":         QuestionPlotLabel,
	"QUESTION_IMAGE_DIMENSION_MAX":    QuestionImageDimension,
	"QUESTION_ASSET_URL_MAX":          QuestionAssetURL,
	"QUIZ_PARTS_MAX":                  QuizParts,
	"QUIZ_QUESTION_PARTS_MAX":         QuizQuestionParts,
	"QUIZ_OPEN_PARTS_MAX":             QuizOpenParts,
	"QUIZ_MARKSCHEME_MAX":             QuizMarkscheme,
	"QUIZ_OPEN_ANSWER_MAX":            QuizOpenAnswer,
	"QUESTION_TOPICS_MAX":             QuestionTopics,
}

// Merged is what readers and validators take of a count or a text length
// that two people's edits at the same moment can merge past (Epo 2026-11-22,
// "Yes, A everywhere"): twice its cap. Editors stop at the cap itself; a
// value past it comes from a merge, a hand-made client, or a paste or
// Duplicate of a block holding one. Past twice it is refused. The
// collaboration server's `limits::merged_cap` and the browser's `mergedCap`
// are the same.
func Merged(cap int) int { return 2 * cap }

// QuestionBoundNames lists QuestionBounds' names in order, for generated files.
func QuestionBoundNames() []string {
	names := make([]string, 0, len(QuestionBounds))
	for name := range QuestionBounds {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// Columns lists every constrained column as "table.column" so the database
// test can verify each CHECK against the constant it mirrors.
var Columns = map[string]int{
	"users.name":                       UserName,
	"users.email":                      Email,
	"workspaces.name":                  WorkspaceName,
	"workspaces.description":           WorkspaceDescription,
	"item_banks.name":                  ItemBankName,
	"item_banks.description":           ItemBankDescription,
	"topics.name":                      TopicName,
	"topics.description":               TopicDescription,
	"files.name":                       FileName,
	"materials.workspace_name":         WorkspaceName,
	"materials.title":                  MaterialTitle,
	"materials.description":            MaterialDescription,
	"assignments.title":                AssignmentTitle,
	"attempts.quiz_name":               MaterialTitle,
	"question_extractions.title":       MaterialTitle,
	"attempts.workspace_name":          WorkspaceName,
	"tags.name":                        TagValue,
	"labels.name":                      LabelName,
	"events.title":                     EventTitle,
	"events.location":                  EventLocation,
	"tasks.title":                      TaskTitle,
	"workspace_invites.email":          Email,
	"conversations.title":              ConversationTitle,
	"editor_assets.name":               FileName,
	"upload_sessions.topic_name":       TopicName,
	"upload_sessions.name":             FileName,
	"reconcile_runs.requested_by_name": UserName,
	"pdf_annotations.text":             PDFAnnotationText,
	"pdf_annotations.comment":          Comment,
	"material_comments.text":           Comment,
	"mcp_connections.client_id":        MCPClientID,
	"mcp_connections.client_name":      MCPClientName,
	"mcp_connections.client_logo_url":  MCPClientLogo,
	"mcp_activity.item_id":             MCPActivityItem,
	"mcp_feedback.message":             MCPFeedback,
}

// Clamp trims s and cuts it to max runes. It is for values the user did not
// type (provider profiles, model output, derived titles), which must land in
// a bounded column instead of failing the request.
func Clamp(s string, max int) string {
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) <= max {
		return s
	}
	return strings.TrimSpace(string([]rune(s)[:max]))
}

// ValidFileName reports a file name of 1 to FileName characters (trimmed)
// with no control character, bidi override or isolate character (the set
// Q313 refuses in comments) and no path separator (Epo 2026-10-24, Q346).
func ValidFileName(name string) bool {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > FileName {
		return false
	}
	return !strings.ContainsFunc(name, func(r rune) bool {
		return unicode.IsControl(r) || (r >= 0x202a && r <= 0x202e) || (r >= 0x2066 && r <= 0x2069) ||
			r == '/' || r == '\\'
	})
}

// ClampFileName cuts name to FileName runes while keeping its extension, which
// sourceupload and editor asset rules read to pick a kind and parser.
func ClampFileName(name string) string {
	name = strings.TrimSpace(name)
	if utf8.RuneCountInString(name) <= FileName {
		return name
	}
	ext := filepath.Ext(name)
	if utf8.RuneCountInString(ext) > 12 {
		ext = ""
	}
	base := strings.TrimSuffix(name, ext)
	return Clamp(base, FileName-utf8.RuneCountInString(ext)) + ext
}
