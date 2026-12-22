-- A file's lineage through clones (Epo 2026-12-22, "Resolve through the copy"):
-- the ids of the files this row descends from, nearest last. Every clone
-- (insertCloneFileTx) writes its source's lineage plus the source's id, so a
-- slide's film link finds the film's copy in the deck's own place
-- (GET /api/files/{id}/films/{linkId}). That lookup is bounded by the deck's
-- workspace (files_ws_idx) or its owner's files (files_user_idx): no index of
-- its own.
ALTER TABLE files ADD COLUMN copied_from text[] NOT NULL DEFAULT '{}';
