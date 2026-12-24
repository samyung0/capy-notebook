-- Which items show a film (Epo 2026-12-24, asset links): whoever can open the
-- item plays the film in it, wherever the film sits. opens: someone who
-- manages the film linked it (its uploader, or an owner or editor of its
-- workspace), so the link opens it to the item's readers and keeps doing so
-- after the linker leaves, or the film is hidden or moved. Without it the film
-- plays by the reader's own access alone. shown: the item's last save shows it;
-- a row stays when it does not, so an undo needs no new link. An assignment's
-- rows are its frozen questions', shown while they or a submitted copy have the
-- film.
CREATE TABLE file_links (
  file_id text NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  material_id text REFERENCES materials(id) ON DELETE CASCADE,
  assignment_id text REFERENCES assignments(id) ON DELETE CASCADE,
  opens boolean NOT NULL,
  shown boolean NOT NULL DEFAULT true,
  CHECK (num_nonnulls(material_id, assignment_id) = 1),
  UNIQUE (material_id, file_id),
  UNIQUE (assignment_id, file_id)
);
CREATE INDEX file_links_file_idx ON file_links(file_id);

-- What is stored now: a note's, set's or quiz's films, and those of published
-- questions. One opens when everyone who edits the item manages the film: it
-- sits in the item's workspace, or belongs to the owner of an item outside
-- workspaces. A canvas's films come with its room's next projection.
INSERT INTO file_links (file_id, material_id, opens)
SELECT f.id, m.id, CASE WHEN m.workspace_id IS NOT NULL THEN f.workspace_id IS NOT DISTINCT FROM m.workspace_id
  ELSE f.user_id = m.owner_user_id OR (f.workspace_id IS NOT NULL
    AND workspace_item_visible(true, f.workspace_id, m.owner_user_id)) END
FROM materials m
CROSS JOIN LATERAL (SELECT DISTINCT v #>> '{}' AS id FROM jsonb_path_query(m.content, 'lax $.**.fileId') v) film
JOIN files f ON f.id = film.id AND f.kind = 'film' AND f.bank_question_id IS NULL AND f.submission_position IS NULL
WHERE m.kind IN ('note', 'quiz', 'flashcards');

INSERT INTO file_links (file_id, assignment_id, opens)
SELECT f.id, a.id, f.workspace_id IS NOT DISTINCT FROM a.workspace_id
FROM assignments a
CROSS JOIN LATERAL (SELECT DISTINCT v #>> '{}' AS id FROM (
  SELECT jsonb_path_query(a.questions, 'lax $.**.fileId')
  UNION ALL
  SELECT jsonb_path_query(t.questions, 'lax $.**.fileId') FROM attempts t
  WHERE t.assignment_id = a.id AND t.submitted_at IS NOT NULL
) q(v)) film
JOIN files f ON f.id = film.id AND f.kind = 'film' AND f.bank_question_id IS NULL AND f.submission_position IS NULL;
