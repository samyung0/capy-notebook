-- PPTX seeds now carry each picture's click link (deck schema 7.0, the films
-- on slides pin, Epo 2026-11-30). Run the Office maintenance window before
-- deployment; the template guards retained edits. DOCX and XLSX seeds are
-- unchanged.
LOCK TABLE source_documents IN SHARE ROW EXCLUSIVE MODE;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM source_documents WHERE format IN ('pptx')
      AND (checkpoint > indexed_checkpoint OR net_tokens > 0 OR running_job_id IS NOT NULL OR rebuild_pending)) THEN
    RAISE EXCEPTION 'Office reset refused: unpublished edits, a refresh in flight or a rebuild pending; run office-maintenance publish-all until status prints zero';
  END IF;
  IF EXISTS (SELECT 1 FROM source_documents WHERE format IN ('pptx'))
      AND NOT EXISTS (SELECT 1 FROM office_editing_pause) THEN
    RAISE EXCEPTION 'Office reset refused: Office editing is not paused; run office-maintenance pause first';
  END IF;
END $$;

-- One statement: delete refresh candidates and saved rows, then bump the
-- epoch (old rooms and tabs can no longer write), drop the state (rooms reseed
-- on the new engine) and empty pending effects.
WITH dropped AS (
  SELECT file_id FROM source_documents WHERE format IN ('pptx')
), candidates AS (
  DELETE FROM source_refresh_candidates c USING dropped WHERE c.file_id = dropped.file_id
), saved_rows AS (
  DELETE FROM source_document_updates u USING dropped WHERE u.file_id = dropped.file_id
)
UPDATE source_documents d
SET epoch = d.epoch + 1, state = NULL, state_seed_sha256 = NULL, seed_bytes = 0, log_bytes = 0, log_rows = 0,
    pending_effects = '[]'::jsonb, effects_cache = NULL,
    net_tokens = 0, running_job_id = NULL, desired_checkpoint = NULL, desired_manual = false,
    refresh_error = NULL, updated_at = now()
FROM dropped
WHERE d.file_id = dropped.file_id;
