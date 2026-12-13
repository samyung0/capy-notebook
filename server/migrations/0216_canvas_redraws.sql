-- Publishing a draft with 5 or more lost canvas pictures (Epo 2026-12-12,
-- todo-canvas-picture-renderer.md §13.6): its lost canvases wait here under
-- the publish's id, drawn two at a time by the API's worker
-- (boardpictures.Worker), while the draft is publishing; once all are drawn
-- it is published as publishing_by asked, with the questions it asked with,
-- in the transaction that clears them. A refused board stops it, what
-- stopped it kept in publish_error ({code, question, sample, detail}) until
-- the next publish; Cancel drops what still waits.
ALTER TABLE assignments
  ADD COLUMN publishing_id text,
  ADD COLUMN publishing_by text,
  ADD COLUMN publishing_questions jsonb,
  ADD COLUMN publish_error jsonb,
  ADD CONSTRAINT assignments_publishing_check CHECK (
    (publishing_id IS NULL) = (publishing_by IS NULL)
    AND (publishing_id IS NULL) = (publishing_questions IS NULL));

-- status: waiting, drawing (claimed_at by a worker, taken again past a
-- minute) or drawn; attempts counts failed draws (3 stop the publish).
CREATE TABLE canvas_redraws (
  assignment_id text NOT NULL REFERENCES assignments(id) ON DELETE CASCADE,
  publish_id text NOT NULL,
  position int NOT NULL,
  question int NOT NULL,
  sample boolean NOT NULL,
  board_id text NOT NULL,
  image_id text NOT NULL,
  pictures jsonb NOT NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'drawing', 'drawn')),
  claimed_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  PRIMARY KEY (assignment_id, position)
);
CREATE INDEX canvas_redraws_open_idx ON canvas_redraws (claimed_at) WHERE status <> 'drawn';
