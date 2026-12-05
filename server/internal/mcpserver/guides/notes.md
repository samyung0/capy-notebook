# Notes

A note is a document of blocks. fetch shows each top-level block as `[id] (type) text`, and what a block holds indented under it. Edits name blocks by these ids.

## What you can write

create_note, and edit_document's insert_markdown and replace_block, take markdown:

- Paragraphs, headings (`#` to `######`), bulleted and numbered lists, block quotes, code fences, horizontal rules (`---`), links and pipe tables.
- Math: `$...$` inline, `$$...$$` on lines of its own.
- Diagrams: a ```` ```mermaid ```` fence holding Mermaid source.
- Charts and plots: ```` ```chart ```` and ```` ```plot ```` fences holding the JSON create_note's description gives. fetch shows one as `(chart)` or `(plot)` with its JSON under `block:`.
- Table views: a ```` ```table-view ```` fence, below.
- An embedded quiz or flashcard set: a ```` ```quiz ```` fence (a YAML or JSON `questions:` list, each question in the stored format save_questions describes) or a ```` ```flashcards ```` fence (a `cards:` list of `front` and `back`). Each becomes a quiz or set of its own, shown inside the note; fetch names it `embedded quiz id=...`, and save_questions or save_flashcards change it by that id.
- Images and audio clips uploaded to the note: `![caption](asset:<asset id>)`, below.

## What you can only keep or remove

People add blocks in the app that you cannot write. fetch shows them; remove_block removes any of them, media included, and replace_block replaces one with markdown.

- `(html_embed)`: an interactive HTML block. fetch shows its caption, not its HTML. An MCP write refuses html-embed fences.
- `(graph)`: a function graph. fetch shows its JSON under `block:`.
- `(canvas_board)`: a drawing board. `(video)`: an embedded video. `(film)`: a film. `(toc)`: a table of contents. `[media]` after a block's type marks one holding media, such as a video or a film. A mention of a person sits inline in text.
- `(callout)` and `(column_group)` hold other blocks: fetch shows their text, with their images and audio indented under them.

## Editing

- replace_text changes words inside one block and keeps its formatting, links and math; prefer it. Its expected_text must occur exactly once in that block as fetch shows it, and math cannot be its target.
- replace_block rewrites one whole block from markdown. Formatting fetch does not show (bold, links, colours) is lost.
- insert_markdown adds blocks after a block id; `"end"` appends, null inserts at the start.
- remove_block removes one block.

Each command names the text it expects: for replace_block and remove_block, the block's whole text as fetch shows it. If someone changed it since your read, the whole call is refused with what the block holds now: fetch again, then send it again. A call holds up to {{.EditCommands}} commands. Edits save at once, people editing the note see them land, and there is no undo: reverse an edit with the opposite one.

A mind map or diagram is one Mermaid block: change it with replace_block and one ```` ```mermaid ```` fence.

## Table views

A table view holds records people sort, group and edit in the app as a table or a kanban board. Its fence holds the block as JSON:

```
{"title": "Reading list",
 "columns": [{"id": "name", "name": "Name", "kind": "title"},
             {"id": "status", "name": "Status", "kind": "select",
              "options": [{"id": "todo", "name": "To read", "color": "gray"},
                          {"id": "done", "name": "Read", "color": "green"}]},
             {"id": "due", "name": "Due", "kind": "date"}],
 "rows": [{"id": "r1", "name": "Campbell ch. 7", "status": "todo", "due": "2026-12-20"}],
 "views": [{"id": "all", "name": "All", "kind": "table", "sort": {"columnId": "due", "dir": "asc"}},
           {"id": "board", "name": "Board", "kind": "kanban", "groupBy": "status"}]}
```

- columns: 1 to {{.TableColumns}}, exactly one of kind `title`; the other kinds are `text`, `number`, `select`, `date` and `checkbox`. A select column's options: up to {{.TableOptions}}, each colour gray, brown, orange, yellow, green, blue, purple, pink or red.
- rows: up to {{.TableRows}}, each its `id` and one key per filled cell, a column's id: text of up to {{.TableCell}} characters, a number of at most {{.TableNumber}} either way, a select option's id, a `"YYYY-MM-DD"` date, or true or false. Leave empty cells out.
- views: up to {{.TableViews}}, kind `table` or `kanban`; `groupBy`, a select column's id, on a kanban only; `sort` optional. The first view is the one a reader sees.
- Ids are 1 to {{.TableID}} letters, digits, `_` or `-`, starting with a letter or digit, unique in their list; no column is called `id`. Names and the title hold up to {{.TableName}} characters. A note holds at most {{.TableCount}} table views. No other keys.

fetch shows a table view as `(table_view)` with no text and its JSON under `block:`, summed up past 5,000 characters; fetch with format `plate` shows it whole. To change one, replace_block with expected_text `""` and one fence of the whole block. It becomes a new block, so an edit someone makes to the old one meanwhile is lost.

## Images and audio

1. A new note can name no uploads: create it first.
2. create_upload_link with the note's id as material_id, then run its curl line. The PUT answers the asset's id. An image is PNG, JPEG, GIF or WebP, at most 2 MiB and {{.ImageSide}} px on each side; an audio clip is MP3, WAV, OGG, FLAC, M4A or AAC. The uploads topic has the rest.
3. Place it with insert_markdown or replace_block: `![caption](asset:<id>)`. An image's `![caption](asset:<id> "small")` shows it at half width. An audio clip becomes a player.

An upload the note does not use is set aside by the note's next save once it is a minute old, and deleted a day later; placing it before then brings it back.

To see what an image shows, view_pages with asset_ids (up to four, as images in the result) or download_file with asset_id (the original, audio too). Both take any asset id fetch shows.
