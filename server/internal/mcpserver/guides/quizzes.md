# Quizzes

A quiz holds questions. fetch shows them as JSON in the stored format, with answers, solutions and mark schemes only when the user may edit the quiz.

## Writing questions

save_questions creates a quiz (workspace_id and title) with its questions, or, with quiz_id, adds questions (after after_question_id, or at the end) and replaces each question whose id is one of the quiz's. A quiz holds at most {{.QuizParts}} parts in all. edit_document's remove_question removes one, naming the question's id and, as expected_text, the whole text of one of its text blocks (`""` for a question with none).

The question format is in save_questions' description: a question has a stem shared by its parts and 1 to {{.QuestionParts}} parts, each with its own blocks, an answer, whole marks from 1 to 20 and a solution; an open or drawn part adds a mark scheme of up to {{.Markscheme}} points adding up to its marks.

## Ids

Give any id to a new question and its parts: Capy gives them ids of its own (`q_...`, `p_...`), which the result lists in the order sent. A replaced question keeps the part ids you send. Answers are kept by part id, so a part id belongs to one question of the quiz: a question naming another question's part id is refused.

## Images and figures

An image block names an image uploaded to this quiz: `{type: "image", image: {assetId}, width, height, description}`. A new quiz has no images yet: create it, upload each image with create_upload_link and the quiz's id as material_id, then add or replace the questions naming the asset ids. An image the quiz does not use is set aside by its next save once it is a minute old, and deleted a day later; naming it before then brings it back. view_pages with asset_ids shows an image; download_file with asset_id gets the original.

Charts, plots and graphs are blocks too, each the JSON a note's fence holds: a chart or plot as create_note's description gives it, a graph as the notes topic's Graphs section does. A canvas block `{type: "canvas"}` is a drawing board that a drawn part (`canvas`) is answered on; save_questions draws on it with `draw`, the ops edit_canvas takes (get_guide's question-canvases topic).

## Graded quizzes

A graded quiz is a copy of a practice quiz, with questions of its own in its own quiz (its `manage.quizId`). save_questions on that quiz changes them, and members get the change when the graded quiz is published or republished. That quiz is not trashed on its own: delete_assignment deletes it with its graded quiz.
