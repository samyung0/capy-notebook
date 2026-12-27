package agenttools

import (
	"fmt"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/imagecheck"
	"github.com/samyung0/capy-notebook/server/internal/sourceupload"
)

// uploadImageRules is what an image of a note or quiz must be, as the
// editor-asset reservation and its header check take it (editorAssetRules,
// imagecheck.CheckEditorImage, the plan catalog's ImageBytes of 2 MiB on every
// plan). The app's browser shrinks and re-encodes an image to fit
// (src/lib/fitImage.ts); an MCP upload is not, so the agent does it (Epo
// 2026-12-05, "yes add").
var uploadImageRules = fmt.Sprintf("An image of a note, quiz, flashcard set or canvas is PNG, JPEG, GIF or WebP (SVG, AVIF, "+
	"HEIC, BMP and TIFF are refused), at most 2 MiB and %d px on each side. Capy does not shrink or "+
	"convert it as the app does in the browser: resize or re-encode a larger or other image first, "+
	"for example with sips or ImageMagick. ", imagecheck.MaxSide)

// The Go write tools (todo-mcp.md §5 rows 9, 10 and 15–21), each running the
// app's own routes as the user in internal/mcpserver. They need capy:write
// and run in the mcp write class, create_upload_link and retry_processing in
// the heavy one (§7). Annotations are explicit (§8): save_topic and
// trash_item are destructive, and nothing here is idempotent.

// write is the MCP block of a write: not read-only, not idempotent.
func write(title string, destructive bool) MCPTool {
	return MCPTool{Title: title, Destructive: destructive}
}

// text is a string of 1 to max characters.
func text(desc string, max int) map[string]any {
	s := map[string]any{"type": "string", "minLength": 1, "maxLength": max}
	if desc != "" {
		s["description"] = desc
	}
	return s
}

// itemType is a file or a material (a note, quiz or flashcard set).
func itemType() map[string]any {
	return enum("file for an uploaded file, material for a note, quiz or flashcard set.", "file", "material")
}

func mcpWriteDefinitions() []Definition {
	workspace := write("Create or change a workspace", false)
	topic := write("Create, change or delete a topic", true)
	update := write("Change an item", false)
	trash := write("Move an item to the trash", true)
	restore := write("Restore an item from the trash", false)
	bankSave := write("Create or change a question bank", true)
	bankCopy := write("Copy bank questions", false)
	upload := write("Upload a file", false)
	upload.Heavy, upload.FileParams = true, []string{"file"}
	retry := write("Process a file again", false)
	retry.Heavy = true
	copyItem := write("Copy an item", false)
	return []Definition{
		mcpOnly(Definition{
			Name: "save_workspace",
			Description: "Create a workspace (a class, to give assignments and mark them, or a personal " +
				"one), or with workspace_id change one's name, description or tags. " +
				"kind is set only when it is made. Creating one is refused past the " +
				"user's workspace limit; changing one needs its owner or an editor. Returns the workspace.",
			InputSchema: obj(map[string]any{
				"workspace_id": str("A workspace id from list_workspaces: change this one. Omit to create."),
				"name":         text("The workspace's name; required to create.", fieldlimits.WorkspaceName),
				"description": map[string]any{"type": "string", "maxLength": fieldlimits.WorkspaceDescription,
					"description": "One line on what it is for; empty clears it."},
				"kind": enum("Only when creating: class (a teacher's, with members and assignments) or "+
					"personal (the default).", "class", "personal"),
				"tags": map[string]any{
					"type": "array", "maxItems": fieldlimits.WorkspaceTags, "uniqueItems": true,
					"items":       text("", fieldlimits.TagValue),
					"description": "Its tags, at most 5; when changing a workspace they replace its tags.",
				},
			}),
			MCP: &workspace,
		}),
		mcpOnly(Definition{
			Name: "save_topic",
			Description: "Create a topic in a workspace, or with topic_id change its name, description or " +
				"place in the workspace's order (0 is first). With delete, delete the topic: its files and " +
				"materials stay in the workspace outside any topic, and a deleted topic cannot be brought " +
				"back (making it again gives it a new id). Needs the workspace's owner or an editor. " +
				"Returns the topic.",
			InputSchema: obj(map[string]any{
				"workspace_id": str("The workspace, from list_workspaces."),
				"topic_id":     str("A topic of that workspace, from list_workspaces: change or delete it. Omit to create."),
				"name":         text("The topic's name; required to create.", fieldlimits.TopicName),
				"description": map[string]any{"type": "string", "maxLength": fieldlimits.TopicDescription,
					"description": "One line on what the topic covers; empty clears it."},
				"order":  map[string]any{"type": "integer", "minimum": 0, "description": "Its place among the workspace's topics, 0 first."},
				"delete": boolean("Delete the topic named by topic_id; nothing else may be given with it."),
			}, "workspace_id"),
			MCP: &topic,
		}),
		mcpOnly(Definition{
			Name: "update_item",
			Description: "Change where an item sits or who sees it, not its content: rename a file, note, " +
				"quiz or flashcard set, file it in a topic or take it out of one, place it right after " +
				"another item of its topic (or first), hide it from the workspace's members or show it " +
				"again, or move a file from outside workspaces into a workspace. Content changes go " +
				"through edit_document, save_questions and save_flashcards. Members see a hidden or shown item change at once. Each change is checked as " +
				"the app checks it; when one is refused, the changes before it in that order stay made, " +
				"and the result says which. Returns the item's place after the changes.",
			InputSchema: obj(map[string]any{
				"type": itemType(),
				"id":   str("The item's id, from list_files."),
				"workspace_id": str("Only for a file outside workspaces: move it into this workspace, " +
					"where the user edits (with topic_id, into that topic)."),
				"name": text("A new name; a file keeps its extension.", fieldlimits.FileName),
				"topic_id": str(`A topic of the item's workspace to file it in, or "none" to take it out ` +
					"of its topic."),
				"after_id": str(`An item of the same topic (or of the items outside topics) to place this ` +
					`one right after, or "first".`),
				"hidden": boolean("true hides it from the workspace's members (its owner and editors still " +
					"see it); false shows it."),
			}, "type", "id"),
			MCP: &update,
		}),
		mcpOnly(Definition{
			Name: "trash_item",
			Description: "Delete a file, note, quiz or flashcard set by moving it to the trash. It " +
				"can be restored with restore_item until the trash deletes it for good (purge_after). Its workspace's members " +
				"no longer see it, and assignments listing it among their files leave it out until it is " +
				"restored (hidden_from_assignments names them); a film notes, quizzes, sets, canvases or graded " +
				"quizzes show can't be shown there until then (shown_in names those the user edits, shown_in_others counts the rest). Allowed to an editor of the item and to the " +
				"user who pays for it. A graded quiz's own quiz (its manage.quizId) is not trashed on its " +
				"own: delete_assignment deletes it with its graded quiz. Returns the trash episode " +
				"restore_item names.",
			InputSchema: obj(map[string]any{
				"type": itemType(),
				"id":   str("The item's id, from list_files."),
			}, "type", "id"),
			MCP: &trash,
		}),
		mcpOnly(Definition{
			Name: "restore_item",
			Description: "Restore a trashed file, note, quiz or flashcard set to where it was. Allowed to " +
				"the user who pays for it and to the workspace's owner. episode_id is the trash episode " +
				"trash_item returned, or list_files with trashed gives.",
			InputSchema: obj(map[string]any{
				"type":       itemType(),
				"id":         str("The trashed item's id."),
				"episode_id": str("Its trash episode."),
			}, "type", "id", "episode_id"),
			MCP: &restore,
		}),
		mcpOnly(Definition{
			Name: "save_bank",
			Description: "Create a question bank, or with bank_id change its name or description, or remove " +
				"questions from it. Write its questions with save_questions and copy them with " +
				"copy_bank_questions; deleting a whole bank, sharing and privacy stay in Capy. " +
				"Creating one is refused past the user's plan limit for banks. With workspace_id the new " +
				"bank is also shared with that workspace's owner and editors, who may then edit its " +
				"questions. Renaming and describing need the bank's owner; My bank keeps its name. " +
				"remove_question_ids needs an editor or the owner and removes those questions for good: a " +
				"bank has no trash, and copies already in quizzes stay. Returns the bank as browse_bank " +
				"lists it.",
			InputSchema: obj(map[string]any{
				"bank_id": str("A bank id from browse_bank: change this one. Omit to create."),
				"name":    text("The bank's name; required to create.", fieldlimits.ItemBankName),
				"description": map[string]any{"type": "string", "maxLength": fieldlimits.ItemBankDescription,
					"description": "What the bank holds; empty clears it."},
				"workspace_id": str("Only when creating: also share the bank with this workspace's owner and " +
					"editors, who may edit it."),
				"remove_question_ids": idList("With bank_id: bank question ids to remove for good, at most 150.",
					1, 150),
			}),
			MCP: &bankSave,
		}),
		mcpOnly(Definition{
			Name: "copy_bank_questions",
			Description: "Copy questions out of a question bank the user reads (browse_bank). Targets: " +
				"another bank they edit (target_bank_id; with move, also remove them from this bank, which " +
				"they must edit); the end of a quiz they edit (quiz_id); or a new quiz in a workspace they " +
				"edit (workspace_id and quiz_name, filed in topic_id when given). A new quiz starts hidden " +
				"from members. With duplicate instead of question_ids, copy the whole bank, its description " +
				"included, into a new bank of the user's named name or \"<name> copy\". Every copy is its " +
				"own: later edits to the bank never reach it. Images and films are copied too and count against the " +
				"user's storage; a quiz links a film its workspace already holds. An image or film Capy cannot copy, " +
				"one over the user's plan's size included, is left out and named in images_dropped, with the whole " +
				"question when a part of it held nothing else, except that a move is refused instead. At most 150 questions go into a quiz, within a quiz's limits. Refused " +
				"when the target bank is full for its owner's plan, past the user's bank limit for a " +
				"duplicate, or past their storage. To put a quiz's questions into a bank, fetch the quiz " +
				"and save them with save_questions and bank_id. Returns how many were copied and where.",
			InputSchema: obj(map[string]any{
				"bank_id": str("The bank to copy from, from browse_bank."),
				"question_ids": map[string]any{
					"type": "array", "minItems": 1, "maxItems": fieldlimits.BankQuestionIDs, "uniqueItems": true,
					"items": map[string]any{"type": "string", "minLength": 1},
					"description": "Bank question ids from browse_bank, in the order to add them: at most " +
						"2,000, or 150 into a quiz.",
				},
				"target_bank_id": str("A bank the user edits: copy into it."),
				"move":           boolean("With target_bank_id: also remove the questions from bank_id."),
				"quiz_id":        str("A quiz the user edits: add the questions at its end."),
				"workspace_id":   str("With quiz_name: the workspace for the new quiz."),
				"quiz_name":      text("The new quiz's title.", fieldlimits.MaterialTitle),
				"topic_id":       str("With quiz_name: a topic of the workspace to file the new quiz in."),
				"duplicate":      boolean("Copy the whole bank into a new bank of the user's; no question_ids."),
				"name":           text("With duplicate: the new bank's name.", fieldlimits.ItemBankName),
			}, "bank_id"),
			MCP: &bankCopy,
		}),
		mcpOnly(Definition{
			Name: "create_upload_link",
			Description: "The only way to put a new file into Capy, an image into a note, quiz, flashcard set or " +
				"canvas, or an audio clip into a note. With artwork=cover the upload immediately replaces the banner on one workspace_id, material_id (note, quiz or set) or bank_id. With artwork=icon it replaces a workspace icon. Supply an image up to 1 MiB. " +
				"Give workspace_id (a workspace the user edits, with topic_id to file it in a topic, or " +
				"\"none\" for the user's files outside workspaces) for a file Capy then processes for search, " +
				"or material_id for an image or audio clip of one (a quiz, set or canvas holds no audio). " +
				"For an interactive molecule use model3d=true with a locally prepared picture and model (get_guide uploads). An audio file uploaded as a " +
				"file needs duration_seconds, measured from the local file, for example with ffprobe -v error " +
				"-show_entries format=duration -of csv=p=0 <file>, rounded up to whole seconds (at most two " +
				"hours); a note's audio clip needs none. " + uploadImageRules + "The app's checks run first: where it goes, " +
				"its type and size, the user's storage and credits. Returns a link good for 15 minutes and " +
				"one upload, and a curl command that sends the file with PUT, such as curl --fail-with-body " +
				"-T 'notes.pdf' '<url>': -T names the local file, read from the current directory, so run it " +
				"there or put the file's path after -T. name, size_bytes and content_type must match the " +
				"bytes sent. The PUT needs a Content-Length of size_bytes, not a chunked body (-T sends one; a " +
				"chunked PUT answers 411). It answers 201 with " +
				"{type (file or asset), id, name, status (a file's processing status)}, or an error as {code, " +
				"message}; a file's processing then shows in list_files as its status, a note's image is " +
				"placed with edit_document's markdown ![caption](asset:<id>), a quiz's image is named in " +
				"save_questions, a card's in save_flashcards and a canvas's in edit_canvas as an image record's asset. An upload is one of the user's at most 8 open at once, their uploads in the " +
				"app included: past that the PUT answers 429 naming too_many_open_uploads: send it again once one " +
				"finishes. When the user's uploads come faster than Capy takes them it answers 503 with " +
				"Retry-After: send it again to the same link then. A link Capy no longer holds (it forgets " +
				"them when it restarts) answers 404: ask for a new one. In ChatGPT, attach the file as file " +
				"instead: Capy fetches and uploads it in this call and returns its id; an attached audio file " +
				"is refused, as nothing can measure its length. Processing is billed as an upload from the " +
				"app is. get_guide's uploads topic has every step and limit.",
			InputSchema: obj(map[string]any{
				"workspace_id": str(`A workspace id from list_workspaces, or "none": upload a file there.`),
				"topic_id":     str("With a workspace: a topic of it to file the file in."),
				"bank_id":      str("A question bank the user owns, for artwork=cover only."),
				"artwork":      enum("Set the banner (cover) or workspace icon (icon) on upload. Omit for ordinary uploads.", "cover", "icon"),
				"model3d":      boolean("With material_id, upload a CAPY3D01 picture for Open 3D. See get_guide uploads for the format."),
				"material_id":  str("A note, quiz, flashcard set or canvas the user edits: upload an image of it, or an audio clip of a note."),
				"name":         text("The file's name with its extension.", fieldlimits.FileName),
				"size_bytes":   map[string]any{"type": "integer", "minimum": 1, "description": "The exact size of the bytes the PUT sends; omitted with file."},
				"content_type": text("The bytes' media type, such as application/pdf; omitted with file.", 255),
				"duration_seconds": intRange("An audio file's length in whole seconds, measured from the "+
					"local file; needed for an audio file in a workspace or outside workspaces.", 1,
					sourceupload.AudioMaxDurationSeconds),
				"file": map[string]any{
					"type": "object", "additionalProperties": false,
					"description": "ChatGPT: a file the user attached, which Capy fetches and uploads now.",
					"properties": map[string]any{
						"download_url": str(""), "file_id": str(""),
						"mime_type": map[string]any{"type": "string"}, "file_name": map[string]any{"type": "string"},
					},
					"required": []string{"download_url", "file_id"},
				},
			}, "name"),
			MCP: &upload,
		}),
		mcpOnly(Definition{
			Name: "retry_processing",
			Description: "Process a file whose processing failed again, from its stored bytes, as the app's " +
				"Retry does. Only the user who pays for the file may, and processing is billed again as " +
				"it was the first time. Its status then shows in list_files.",
			InputSchema: obj(map[string]any{
				"file_id": str("A failed file's id, from list_files."),
			}, "file_id"),
			MCP: &retry,
		}),
		mcpOnly(Definition{
			Name: "copy_item",
			Description: "Copy a file, note, quiz or flashcard set into a workspace the user edits, or " +
				`outside workspaces with workspace_id "none", under a new name and optionally in a topic. ` +
				"A file's copy shares the original's processing, so nothing is processed again: prefer " +
				"it to downloading and uploading a file again. A class's viewers cannot copy its items. " +
				"A quiz or flashcard set from explore may be copied too, when the user asks for a copy. " +
				"A film it shows stays linked when the user uploaded it or edits its workspace, else is copied " +
				"with it; what could not be copied is left out and named in images_dropped. Returns the copy's id.",
			InputSchema: obj(map[string]any{
				"type":         itemType(),
				"id":           str("The item to copy, from list_files or explore."),
				"workspace_id": str(`A workspace id from list_workspaces, or "none" for the user's own items outside workspaces.`),
				"name":         text("The copy's name.", fieldlimits.FileName),
				"topic_id":     str("A topic of that workspace to put the copy in."),
			}, "type", "id", "workspace_id", "name"),
			MCP: &copyItem,
		}),
	}
}
