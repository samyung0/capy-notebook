-- A film a bank question shows is a file of the question's own (Epo
-- 2026-12-22, "Copy owned by the question"): a row on the same stored film, in
-- no Files list, read by whoever reads the bank, charged to whoever added it
-- (files.user_id, as every file) and deleted with the question. It sits in no
-- workspace, so every query over a person's own files keeps to
-- bank_question_id IS NULL; it is never trashed, moved or handed in.
ALTER TABLE files
  ADD COLUMN bank_question_id text REFERENCES item_bank_questions(id) ON DELETE CASCADE,
  ADD CONSTRAINT files_bank_question_film CHECK (bank_question_id IS NULL OR (
    kind = 'film' AND workspace_id IS NULL AND submission_position IS NULL AND trashed_at IS NULL));
CREATE INDEX files_bank_question_idx ON files(bank_question_id) WHERE bank_question_id IS NOT NULL;
