-- Canvas boards are board JSON in Postgres, not gzipped Yjs files in the
-- bucket (Epo 2026-12-12, todo-canvas-picture-renderer.md §13), kept as `json`,
-- the text as sent and checked (jsonb would write its numbers back in full,
-- and a board is always read whole): a student's
-- drawing answer in drawings.board, a question's canvas, a drawn sample answer
-- and a bank question's canvas in their editor asset row's board (the 'board'
-- purpose stays, so every copy carries it as it carries the row). The board
-- is checked (outline, depth, text, 525 KiB of compact JSON) and charged at its
-- gzipped size in Go (internal/boardjson); a board row has no object.
--
-- No board kept so far is converted (there is no stored data): every drawing
-- answer and board asset goes. Their objects, images and pictures queue for
-- the reaper and their charges go through the rows' own triggers.
DELETE FROM drawings;
DELETE FROM editor_assets WHERE purpose = 'board';

-- account_blob_refs reads a row's blob columns from to_jsonb of the whole
-- row, which would copy a board at every insert and delete of a row holding
-- one (about 3.7 ms a drawing). The two tables holding boards read their blob
-- columns by name instead, so the board is never touched; blob_ref_moved is
-- account_blob_refs's step for one column.
CREATE FUNCTION blob_ref_moved(old_path text, new_path text)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF old_path IS DISTINCT FROM new_path THEN
    PERFORM blob_ref(new_path);
    PERFORM blob_unref(old_path, interval '0');
  END IF;
END;
$$;

CREATE FUNCTION account_drawing_blob_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM blob_ref_moved(
    CASE WHEN TG_OP <> 'INSERT' THEN OLD.image_key END,
    CASE WHEN TG_OP <> 'DELETE' THEN NEW.image_key END);
  RETURN NULL;
END;
$$;

CREATE FUNCTION account_editor_asset_blob_refs()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM blob_ref_moved(
    CASE WHEN TG_OP <> 'INSERT' THEN OLD.object_path END,
    CASE WHEN TG_OP <> 'DELETE' THEN NEW.object_path END);
  PERFORM blob_ref_moved(
    CASE WHEN TG_OP <> 'INSERT' THEN OLD.thumbnail_key END,
    CASE WHEN TG_OP <> 'DELETE' THEN NEW.thumbnail_key END);
  RETURN NULL;
END;
$$;

DROP TRIGGER drawings_blob_refs_after ON drawings;
ALTER TABLE drawings
  DROP COLUMN board_key,
  ADD COLUMN board json NOT NULL;
CREATE TRIGGER drawings_blob_refs_after
AFTER INSERT OR UPDATE OF image_key OR DELETE ON drawings
FOR EACH ROW EXECUTE FUNCTION account_drawing_blob_refs();

DROP TRIGGER editor_assets_blob_refs_after ON editor_assets;
CREATE TRIGGER editor_assets_blob_refs_after
AFTER INSERT OR UPDATE OF object_path, thumbnail_key OR DELETE ON editor_assets
FOR EACH ROW EXECUTE FUNCTION account_editor_asset_blob_refs();

ALTER TABLE editor_assets
  ADD COLUMN board json,
  ADD CONSTRAINT editor_assets_board_check CHECK (
    (purpose = 'board') = (board IS NOT NULL)
    AND (purpose = 'board') = (object_path = '')),
  DROP CONSTRAINT editor_assets_size_check,
  ADD CONSTRAINT editor_assets_size_check CHECK (
    (purpose IN ('image','cover') AND size_bytes <= 20971520) OR
    (purpose='audio' AND size_bytes <= 104857600) OR
    (purpose='pdf' AND size_bytes <= 52428800) OR
    (purpose='file' AND size_bytes <= 104857600) OR
    (purpose='board' AND size_bytes <= 537600)
  );
