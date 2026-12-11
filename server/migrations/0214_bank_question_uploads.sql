-- A bank question's own images and boards from the app (Epo 2026-12-08,
-- "S1, build it"): a bank editor uploads them through the bank's
-- question-uploads route as rows naming the bank (item_bank_id), which wait in
-- the trash; the question's Save takes the caller's own out of it and names
-- the question too (bank_question_id), keeping the row and its charge. Unused
-- ones are purged a day later, as a cover upload never used is. The upload's
-- (asset_id, item_bank_id) key keeps item_bank_id on the row it adopts.
ALTER TABLE editor_assets
  DROP CONSTRAINT editor_assets_item_bank_cover_check,
  ADD CONSTRAINT editor_assets_item_bank_check CHECK (
    item_bank_id IS NULL OR (workspace_id IS NULL AND material_id IS NULL AND assignment_id IS NULL
      AND ((purpose = 'cover' AND bank_question_id IS NULL) OR purpose IN ('image', 'board'))));
