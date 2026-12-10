# Question canvases

A canvas block `{"type": "canvas"}` is a drawing board inside a question, in its opening text, a group or a part's text, one in each. A canvas part (answer `{"type": "canvas"}`) is answered by drawing on the canvas in its own text, or, with `"shared": true`, on the one in the opening text or its group. Students draw on a copy of it, where what the question drew stays in place.

## Drawing on it

save_questions takes `draw` on a canvas block: the ops edit_canvas takes (add, edit, replace and remove, with the records the canvas pages give), up to {{.OpsMax}} a canvas and {{.DrawingsMax}} canvases a call.

- `{"type": "canvas", "draw": [...]}` draws on a new board.
- `{"type": "canvas", "board": "...", "image": "...", "draw": [...]}` changes the drawing the block has: keep its board and image as fetch shows them, and name its records by the ids and seen its board reads give (below). A block without draw keeps its drawing as it is.

Capy applies the ops, draws the picture students and the grader see, and stores both with the question; the saved question names them as `{"type": "canvas", "board", "image"}`, with new ids each time. A refused op or a picture that could not be drawn saves nothing, and the refusal says why.

A quiz takes drawings once it exists: create it with its canvas blocks empty, then save the questions again with quiz_id and draw. In a bank, draw changes a replaced question's own canvas, or draws a new one.

## The answer area

The picture shows the canvas's answer area, 1920 × 1200 board units: from (0, 0) on a new board, x to the right and y down. A drawing kept from the app has its area where its author left it, which its board read gives. Everything you draw must lie inside the area (a record's box as turned, a shape's marks, a connector's ends); an op that reaches outside is refused, naming the record, its box and the area. A text's or note's box is checked as you give it: Capy does not measure the words, so give it a box that holds them.

The area is also where students answer, so leave them room: keep the figure to one side or small, unless they are to draw on it.

## What it holds

A question's canvas holds {{.QuestionHeld}} records. It holds no {{.QuestionRefused}}: put an image in the question's text as an image block. A note there holds text, not images.

## Reading it back

fetch with a drawn canvas's board id (the `board` in the question JSON fetch or browse_bank gives) reads its records as a canvas reads, a page at a time or with block_id one record whole, with its version, bounds, `area` and a link to its picture (`image_url`) in metadata, and the picture after the first page's JSON. A student's drawing reads the same way by its id, the `{drawing: id}` in their answers.
