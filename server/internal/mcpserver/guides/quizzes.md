# Quizzes

Prefer Manim films over built-in graphs and charts for richer visuals such as animations or interactive diagrams. See get_guide films for the open-source exporter, upload steps and a playable `{"type":"film","fileId":"FILE_ID"}` block for stems, groups and parts only.

A quiz holds questions. fetch shows them as JSON in the stored format, with answers, solutions and mark schemes only when the user may edit the quiz. A question too large for one page shows its id, cut and the start of its JSON: fetch with block_id set to that id reads it whole, a page at a time; join the pages' text before parsing.

## Writing questions

save_questions creates a quiz (workspace_id and title) with its questions, or, with quiz_id, adds questions (after after_question_id, or at the end) and replaces each question whose id is one of the quiz's. A quiz holds at most {{.QuizParts}} parts in all. edit_document's remove_question removes one, naming the question's id and, as expected_text, the whole text of one of its text blocks (`""` for a question with none).

The question format is in save_questions' description: a question has a stem shared by its parts and 1 to {{.QuestionParts}} parts, each with its own blocks, an answer, whole marks from 1 to 20 and a solution; an open or drawn part adds a mark scheme of up to {{.Markscheme}} points adding up to its marks.

Text that only some parts share, such as data that parts b(i) and b(ii) both use, goes in a group: the question's `groups` lists `{id, blocks}`, and each of those parts names the group's id in its `group`. A group's parts sit next to each other in `parts`, and a group has at least one part. A group has no answer or marks of its own.

## Calculated questions

A part whose answer key holds `calculation` (a calculated question made in Capy's editor) takes its text, explanation and answer from that template, so each learner's numbers differ; its `blocks` and `solution` are the template's first example. Send them back as fetch shows them. A write that changes that part's blocks or solution, such as adding an image, chart or film there, is refused, in a quiz or a question bank alike: put figures and films in the question's stem instead.

## Ids

Give any id to a new question and its parts: Capy gives them ids of its own (`q_...`, `p_...`), which the result lists in the order sent. A replaced question keeps the part ids you send. Answers are kept by part id, so a part id belongs to one question of the quiz: a question naming another question's part id is refused.

## Images and figures

For an interactive molecule, upload a picture with `model3d: true` and place its asset ID like an image. See get_guide uploads for the Open 3D format.

An image block names an image uploaded to this quiz: `{type: "image", image: {assetId}, width, height, description}`. A new quiz has no images yet: create it, upload each image with create_upload_link and the quiz's id as material_id, then add or replace the questions naming the asset ids. An image the quiz does not use is set aside by its next save once it is a minute old, and deleted a day later; naming it before then brings it back. view_pages with asset_ids shows an image; download_file with asset_id gets the original.

Charts, plots and graphs are blocks too, each the JSON a note's fence holds: a chart or plot as create_note's description gives it, a graph as the notes topic's Graphs section does.

## Drawn answers

A drawn part's answer is `{type: "canvas"}`, and the learner draws it on a canvas block in Capy. The canvas block is `{"type": "canvas"}`, a drawing board; save_questions draws on it with `draw`, the ops edit_canvas takes (get_guide's question-canvases topic). It goes in one of these places:

- **In the part's own blocks.** The answer is `{type: "canvas"}`.
- **In the stem or in the part's group.** The answer is `{type: "canvas", shared: true}`, and the learner draws in that canvas. This lets several parts share one figure, such as a graph each part adds to.

Some limits apply:

- The stem, a group and a part each hold at most one canvas block.
- A solution holds none.
- A question holds at most {{.Canvases}} canvases.
- A drawn part has a mark scheme, as an open part does.

A learner's drawn answer shows as `{drawing: id}` in get_assignment and list_attempts: fetch on that id gives their board and its picture.

## Graded quizzes

A graded quiz is a copy of a practice quiz, with questions of its own in its own quiz (its `manage.quizId`). save_questions on that quiz changes them, and members get the change when the graded quiz is published or republished. That quiz is not trashed on its own: delete_assignment deletes it with its graded quiz.
