package agenttools

import (
	"fmt"
	"strconv"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/questions"
)

// The pipeline writes (todo-mcp.md §5 rows 11–14): create_note rides on
// create_material and edit_document on its chat definition, each with an MCP
// block of its own; save_questions and save_flashcards are MCP-only. The
// retrieval service runs all four through the internal create and edit routes
// with the MCP actor (internal_actor.go), so the app's routes decide who may
// write (§1, D9). They need capy:write and run in the mcp write class (§7).
// edit_document is destructive, since it removes (§8); nothing here is
// idempotent.

// pipelineWrite is the MCP block of a write the retrieval service runs.
func pipelineWrite(title string, destructive bool) MCPTool {
	m := write(title, destructive)
	m.Pipeline = true
	return m
}

// noteMarkdown is the markdown a note is written in on MCP: the editor's
// import, with quiz fences in the stored question format, graphs and table
// views (their JSON in get_guide's notes topic, Epo 2026-12-05), and the note's own
// uploaded images and audio by asset id.
var noteMarkdown = "Markdown, with $math$ and ```mermaid fences for diagrams. A note may also hold " +
	noteFigureFences + "```graph fences (a coordinate plane of formula rows, points and what is built on " +
	"them; get_guide's notes topic gives their JSON), ```table-view fences (records shown as a table or " +
	"kanban board; their JSON is in the same topic), ```quiz fences (a YAML or JSON `questions:` list, each question in the stored " +
	"format fetch returns for a quiz) and ```flashcards fences (a `cards:` list of `front` and `back`), " +
	"each becoming a quiz or flashcard set embedded in the note. An image or audio clip uploaded to " +
	"the note (create_upload_link with its material_id) is placed with ![caption](asset:<asset id>), " +
	`the id its PUT answered (title "small" for an image at half width); any other image becomes a ` +
	"link. Prefer Manim films to charts and graphs for richer visuals. See get_guide films for export and ```film fences. For interactive HTML use a ```html-embed fence with YAML caption and html. Read get_guide notes for the sandbox rules and example."

// creating is the create arguments of save_questions and save_flashcards: the
// retrieval service needs workspace_id and title to create, and refuses them
// beside an existing item's id.
func creating(what string) map[string]any {
	return map[string]any{
		"workspace_id": str(`To create ` + what + `: a workspace id from list_workspaces, where the user ` +
			`edits, or "none" for the user's own items outside workspaces.`),
		"title":    text("To create "+what+": its title.", fieldlimits.MaterialTitle),
		"topic_id": str("To create " + what + " in a workspace: a topic of it to file it in."),
	}
}

func mcpCreateNote() *MCPTool {
	m := pipelineWrite("Create a note", false)
	m.Name = "create_note"
	m.Description = "Create a new note from markdown, in a workspace the user edits (filed in topic_id " +
		`when given) or outside workspaces with workspace_id "none". Change an existing note with ` +
		"edit_document; a quiz or flashcard set of its own is save_questions or save_flashcards. " + noteMarkdown + " A new note has no " +
		"images yet: create it, upload each image with create_upload_link and the note's id as " +
		"material_id, then place it with edit_document. Returns the note's id " +
		"and the ids of its top-level blocks, which edit_document and fetch name (block_ids_cut: true when " +
		"they are too many for one result; fetch lists them all)."
	m.InputSchema = obj(map[string]any{
		"workspace_id": str(`A workspace id from list_workspaces, where the user edits, or "none" for the ` +
			"user's own notes outside workspaces."),
		"title":    text("The note's title.", fieldlimits.MaterialTitle),
		"markdown": map[string]any{"type": "string", "minLength": 1, "description": "The note's content."},
		"topic_id": str("With a workspace: a topic of it to file the note in."),
	}, "workspace_id", "title", "markdown")
	return &m
}

// MCPEditCommandsMax is how many commands one edit_document call holds.
const MCPEditCommandsMax = 20

// mcpEditCommands are edit_document's commands on MCP: a note's block edits
// as the chat sends them, update_block (MCP only, Epo 2026-12-05: a figure or
// table view changed in place by id), and removals of a question or a card,
// which expect what fetch shows of them.
func mcpEditCommands() map[string]any {
	variant := func(name, desc string, props map[string]any, required ...string) map[string]any {
		props["type"] = map[string]any{"const": name}
		s := obj(props, append([]string{"type"}, required...)...)
		s["description"] = desc
		return s
	}
	block := str("A block id fetch shows, as [id].")
	expected := func(desc string) map[string]any {
		return map[string]any{"type": "string", "maxLength": 200_000, "description": desc}
	}
	markdown := map[string]any{"type": "string", "minLength": 1, "maxLength": 200_000,
		"description": "Note markdown, as create_note takes it."}
	remove := obj(map[string]any{
		"elements": idList("A graph's element ids.", 1, 0),
		"columns":  idList("A table view's column ids; each takes its cells and the sorts naming it.", 1, 0),
		"rows":     idList("A table view's row ids.", 1, 0),
		"views":    idList("A table view's view ids.", 1, 0),
	})
	remove["description"] = "Entries to take out of a graph or table view, by list and id, after block applies."
	return map[string]any{"oneOf": []any{
		variant("replace_text", "A note: replace text inside one block, keeping the block's formatting, "+
			"links and math; prefer it to replace_block.", map[string]any{
			"target_id":     block,
			"expected_text": expected("The exact text to replace as fetch shows it in that block, without math; it must occur there once."),
			"text":          expected("The plain replacement text; empty deletes the expected text."),
		}, "target_id", "expected_text", "text"),
		variant("replace_block", "A note: rewrite one block from markdown as a new block (formatting fetch "+
			"does not show is lost); a chart, plot, graph or table view changes in place with update_block. "+
			"A mind map or diagram takes one ```mermaid fence. For an HTML embed use one ```html-embed fence and empty expected_text.", map[string]any{
			"block_id":      block,
			"expected_text": expected("The block's whole text as fetch shows it."),
			"markdown":      markdown,
		}, "block_id", "expected_text", "markdown"),
		variant("insert_markdown", "A note: add blocks from markdown.", map[string]any{
			"after_block_id": map[string]any{"type": []string{"string", "null"},
				"description": `Insert after this block; "end" appends after the last block, null inserts at the start.`},
			"markdown": markdown,
		}, "after_block_id", "markdown"),
		variant("update_block", "A note: change a chart, plot, graph or table view in place, under its id, "+
			"sending only what changes. It expects no text: what it does not send stays as people left "+
			"it.", map[string]any{
			"block_id": block,
			"block": map[string]any{"type": "object", "additionalProperties": true,
				"description": "What changes, in the JSON fetch shows under block:. A chart or plot: its " +
					"whole block. A graph or table view: each key sent replaces its own (null removes it), " +
					"except the lists keyed by id (a graph's elements; a table view's columns, rows and " +
					"views), whose entries merge by id: a new id is added at the end, an existing one " +
					"changes only the keys sent, null removing one (such as a row's cell)."},
			"remove": remove,
		}, "block_id"),
		variant("remove_block", "A note: remove one block, media included.", map[string]any{
			"block_id":      block,
			"expected_text": expected("The block's whole text as fetch shows it."),
		}, "block_id", "expected_text"),
		variant("remove_question", "A quiz: remove one question.", map[string]any{
			"question_id": str("A question's id from fetch."),
			"expected_text": expected("The whole text of one of the question's text blocks as fetch shows it " +
				`(spacing may differ); "" for a question with no text block.`),
		}, "question_id", "expected_text"),
		variant("remove_card", "A flashcard set: remove one card.", map[string]any{
			"card_id":        str("A card's id from fetch."),
			"expected_front": expected("The card's front as fetch shows it."),
		}, "card_id", "expected_front"),
	}}
}

func mcpEditDocument() *MCPTool {
	m := pipelineWrite("Edit a note, quiz or flashcard set", true)
	m.Description = "Change a note's content, or remove a quiz's questions or a set's cards; to add or " +
		"replace questions and cards use save_questions and save_flashcards, and to rename, move or " +
		"hide an item update_item. It edits the item as it is now. Each command names " +
		"its target by the id fetch shows and, but for update_block, the text it expects there; one stale expectation " +
		"refuses the whole call, saying what the target holds now. A note takes replace_text, " +
		"replace_block, update_block, insert_markdown and remove_block; a mind map or diagram replace_block on its " +
		"one block; a quiz remove_question; a flashcard set remove_card. Edits save at once and people editing " +
		"see them land. There is no undo: reverse an edit with the opposite one. Returns the ids of " +
		"the blocks the markdown became (block_ids_cut: true when they are too many for one result)."
	m.InputSchema = obj(map[string]any{
		"id": str("The note's, quiz's or set's id, from list_files or search."),
		"commands": map[string]any{
			"type": "array", "minItems": 1, "maxItems": MCPEditCommandsMax, "items": mcpEditCommands(),
		},
	}, "id", "commands")
	return &m
}

// mcpPipelineWriteDefinitions are save_questions and save_flashcards, the
// MCP-only writes the retrieval service runs; the chat writes questions and
// cards with its own tools.
func mcpPipelineWriteDefinitions() []Definition {
	codingLimits := fmt.Sprintf("Give 1 to %d cases in each list, strings up to %d characters "+
		"for input and expected and %d for starter.", questions.CodingCasesMax, questions.CodingTextMax, questions.CodingSourceMax)
	questions := pipelineWrite("Save quiz questions", false)
	cards := pipelineWrite("Save flashcards", false)
	questionProps := creating("a quiz")
	questionProps["quiz_id"] = str("A quiz the user edits, from list_files (a note's embedded quiz too): add to " +
		"and replace questions of it. Omit to create a quiz.")
	questionProps["after_question_id"] = str("With quiz_id: add the new questions after this question of " +
		"it, in order; omitted, they go at the end.")
	questionProps["questions"] = map[string]any{
		"type": "array", "minItems": 1, "maxItems": fieldlimits.QuizParts,
		"items": map[string]any{"type": "object", "additionalProperties": true,
			"description": "A question in the stored format fetch returns for a quiz, answers, solutions " +
				"and mark schemes included; its id names the question it replaces. With bank_id it may " +
				"carry tags."},
	}
	questionProps["bank_id"] = str("A question bank the user edits, from browse_bank: add to and replace " +
		"questions of it.")
	cardProps := creating("a set")
	cardProps["set_id"] = str("A flashcard set the user edits, from list_files (a note's embedded set " +
		"too): add to and replace cards of it. Omit to create a set.")
	cardProps["cards"] = map[string]any{
		"type": "array", "minItems": 1, "maxItems": fieldlimits.CardCount,
		"items": obj(map[string]any{
			"id":       str("A card's id from fetch: replace that card."),
			"front":    text("", fieldlimits.CardFront),
			"back":     text("", fieldlimits.CardBack),
			"film":     nullable(str("Front Manim film file ID from list_files. Null removes it, omitted keeps it.")),
			"backFilm": nullable(str("Back Manim film file ID, as film for the front.")),
			"image": nullable(str("The one image shown on the card's front under its text: the asset id " +
				"create_upload_link answered for an image uploaded to this set. null removes a replaced " +
				"card's image; left out, a replaced card keeps its image. Refused while the front shows a film.")),
			"backImage": nullable(str("The one image shown on the card's back under its text, as image is " +
				"for the front. Refused while the back shows a film.")),
		}, "front", "back"),
	}
	return []Definition{
		mcpOnly(Definition{
			Name: "save_questions",
			Description: "Write quiz or question bank questions: create a quiz, add and replace questions of one " +
				"(a graded quiz's own quiz too, whose changes reach members when it is published or " +
				"republished), or add and replace questions of a bank. Without " +
				"quiz_id it creates a quiz titled title in a workspace the user edits (filed in topic_id when " +
				"given) or outside workspaces with workspace_id \"none\"; a new quiz starts hidden from the " +
				"workspace's members until update_item shows it. With quiz_id, a question whose id is one of " +
				"the quiz's replaces that question in place, and every other question is added with a new id, " +
				"after after_question_id or at the end. edit_document removes questions. Questions are in the " +
				"stored format fetch returns for a quiz: {id, stem: blocks, parts: 1 to 7 parts, layout: " +
				"paper or split, labels: letters or numbers, groups (optional)}; a new question's id is Capy's " +
				"(give any, or one of the quiz's to replace it). The stem is text shared by every part, often " +
				"empty; each part's blocks hold its own question. groups: [{id, blocks}] is text shared by " +
				"some parts only (such as the data parts b(i) and b(ii) use): each such part names the " +
				"group's id in group, a group's parts sit next to each other, and a group has at least one " +
				"part and no answer or marks. layout paper is the usual one (split is the app's Split " +
				"view). A part: {id (give any for an added question, whose parts get Capy's ids; a " +
				"replaced question (in a quiz) keeps the part ids sent, which no other question of the quiz " +
				"may use), blocks (at least one), answer, " +
				"marks (whole, 1 to 20), solution: blocks, group (optional)}; an open or canvas part adds markscheme: [{text, " +
				"marks (whole)}], adding up to its marks, and no other part has one. Blocks: {type: \"text\", " +
				"text} with $LaTeX$, **bold**, *italic* and __underline__; {type: \"table\", header: true or " +
				"false, rows: [[cell]]}; {type: \"image\", image: {assetId}, width, height (pixels), " +
				"description}; prefer a Manim film {type: \"film\", fileId} for richer visuals in quiz stems, groups and part blocks only (get_guide films). A chart, plot or graph block is the JSON a note's ```chart, ```plot or ```graph " +
				"fence holds (get_guide's notes topic); {type: \"canvas\"} is a drawing board to answer on, at most " +
				"one in the stem, a group or a part (none in a solution) and " + strconv.Itoa(fieldlimits.QuestionCanvases) +
				" in a question; draw on it takes the ops edit_canvas takes, which Capy draws and stores with the " +
				"question (get_guide's question-canvases topic). An answer is {type, …}: " +
				"mcq {options (2 or more), correct: [option indexes from 0], multiple: true for checkboxes}; " +
				"boolean {correct}; short {accepted: [answers], unit for a quantity}; open {accepted: [] or " +
				"[one sample answer]}; matching {options, pairs: [{left, right: option index}]}; ordering " +
				"{items, in the right order}; gaps {accepted: one list per gap, the part's text numbering " +
				"them (1) ______, (2) ______}; canvas {} (answered by drawing in a canvas block among the " +
				"part's own blocks) or {shared: true} (drawn in the canvas block of the stem, or of the " +
				"part's group); coding {language: javascript, typescript, python or java (class Solution with public static String solve(String input)), " +
				"starter: code defining solve(input) returning a string, samples: [{input, expected}], " +
				"hidden: [{input, expected}], reference?: private sample solution string, program?: true (a whole " +
				"program instead of solve: it reads input on standard input and its printed output is compared, " +
				"ignoring space ending a line and line breaks ending the output; JavaScript and TypeScript get Node's require, " +
				"process and readline, Java is class Main with main)}. " + codingLimits + " For a coding assignment keep " +
				"the source quiz hidden and use save_assignment with kind graded_quiz. An image block names an " +
				"image of this quiz (create_upload_link with the quiz's material_id uploads one), so a new " +
				"quiz takes its images in a second call. Returns the quiz's id and each question's id and " +
				"part ids in the order sent. With bank_id instead (a bank the user edits, from browse_bank; " +
				"no quiz_id, title, workspace_id, topic_id or after_question_id): a question whose id is one " +
				"of the bank's replaces it, and every other is added with a new id. A bank has no order, and " +
				"a replaced bank question keeps the part ids sent. A question may carry tags (at most 10, no " +
				"commas): an added question's are its tags, none when left out; a replaced question takes " +
				"the tags given ([] clears them) and keeps its tags when they are left out. An image block " +
				"may name any image the user can open (a quiz's, a note's, another bank's), and a film block any film, which is copied " +
				"into the bank and counts against the user's storage; one Capy cannot copy (the user cannot " +
				"open it, it is unfinished, or it is over their plan's image size) is left out and named in " +
				"images_dropped, and a film over their plan's file size refuses the question. Bank questions are saved one at a time: when one is refused, those before " +
				"it stay saved and the result says which. save_bank removes a bank's questions. To put bank " +
				"questions into a quiz, use copy_bank_questions, which copies their images and films too: with " +
				"quiz_id this tool refuses a browse_bank row's tags and dates and the bank's images.",
			InputSchema:        obj(questionProps, "questions"),
			Mutates:            true,
			Concurrency:        "mutate",
			RequiredOperations: []Operation{OpMaterialCreate, OpDocumentEdit},
			Retention:          RetainFull,
			MCP:                &questions,
		}),
		mcpOnly(Definition{
			Name: "save_flashcards",
			Description: "Write flashcards: create a set, or add and replace cards of one. Without set_id it " +
				`creates a set titled title in a workspace the user edits (filed in topic_id when given) or ` +
				`outside workspaces with workspace_id "none". With set_id, a card whose id is one of the ` +
				"set's replaces that card's front and back in place, and every other card is added at the " +
				"end. Each face may show one image (image on the front, backImage on the back): a new set " +
				"has none, so create it, upload each image with create_upload_link and the set's id, then " +
				"add or replace the cards. A face may instead show a film, linked by film or backFilm. " +
				"Omit a visual to keep it or clear it with null before switching kinds. See get_guide films. " +
				"edit_document removes cards. Returns the set's id, and with set_id each card's id in the " +
				"order sent; fetch lists every card with its id, its images (image, backImage) and its " +
				"films' file ids (film, backFilm).",
			InputSchema:        obj(cardProps, "cards"),
			Mutates:            true,
			Concurrency:        "mutate",
			RequiredOperations: []Operation{OpMaterialCreate, OpDocumentEdit},
			Retention:          RetainFull,
			MCP:                &cards,
		}),
	}
}
