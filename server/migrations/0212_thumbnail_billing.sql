-- Thumbnails are charged to whoever pays for their item (Epo 2026-12-08,
-- superseding the 2026-10-11 platform-cost rule), and canvases take one.
--   *.thumbnail_bytes: the stored thumbnail's size, counted beside size_bytes
--     by each table's storage trigger and the recount. 0 with a key is a
--     thumbnail from before this migration (200 px, uncharged): a browser
--     redraws it at the new size when its file or canvas next opens, and the
--     redraw is charged.
--   materials.thumbnail_key: a canvas's board drawn by the browser
--     (thumbs/{material id}/{sha256}.webp), a counted blob reference.
--   materials.thumbnail_captured_at: the 60 s capture interval, as files'.
ALTER TABLE files ADD COLUMN thumbnail_bytes integer NOT NULL DEFAULT 0
  CHECK (thumbnail_bytes >= 0);
ALTER TABLE editor_assets ADD COLUMN thumbnail_bytes integer NOT NULL DEFAULT 0
  CHECK (thumbnail_bytes >= 0);
ALTER TABLE materials
  ADD COLUMN thumbnail_key text,
  ADD COLUMN thumbnail_bytes integer NOT NULL DEFAULT 0 CHECK (thumbnail_bytes >= 0),
  ADD COLUMN thumbnail_captured_at timestamptz;

DROP TRIGGER IF EXISTS materials_blob_refs_after ON materials;
CREATE TRIGGER materials_blob_refs_after
AFTER INSERT OR UPDATE OF thumbnail_key OR DELETE ON materials
FOR EACH ROW EXECUTE FUNCTION account_blob_refs('thumbnail_key');

-- As 0203's, with each row's thumbnail counted beside its bytes.
CREATE OR REPLACE FUNCTION account_file_storage()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_bytes bigint := 0;
  new_bytes bigint := 0;
  old_bill bigint := 0;
  new_bill bigint := 0;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    IF OLD.submission_position IS NULL THEN
      old_bytes := OLD.size_bytes + OLD.thumbnail_bytes;
    ELSIF OLD.billed_to IS NOT NULL AND OLD.trashed_at IS NULL THEN
      old_bill := OLD.size_bytes + OLD.thumbnail_bytes;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.submission_position IS NULL THEN
      new_bytes := NEW.size_bytes + NEW.thumbnail_bytes;
    ELSIF NEW.billed_to IS NOT NULL AND NEW.trashed_at IS NULL THEN
      new_bill := NEW.size_bytes + NEW.thumbnail_bytes;
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF new_bytes <> 0 THEN
      PERFORM adjust_user_storage_used(NEW.user_id, new_bytes);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF old_bytes <> 0 THEN
      PERFORM adjust_user_storage_used(OLD.user_id, -old_bytes);
    END IF;
  ELSIF OLD.user_id IS DISTINCT FROM NEW.user_id THEN
    PERFORM adjust_user_storage_used(OLD.user_id, -old_bytes);
    PERFORM adjust_user_storage_used(NEW.user_id, new_bytes);
  ELSIF old_bytes <> new_bytes THEN
    PERFORM adjust_user_storage_used(NEW.user_id, new_bytes - old_bytes);
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.billed_to IS NOT DISTINCT FROM NEW.billed_to THEN
    PERFORM append_user_storage_delta(NEW.billed_to, new_bill - old_bill);
  ELSE
    IF TG_OP <> 'INSERT' THEN
      PERFORM append_user_storage_delta(OLD.billed_to, -old_bill);
    END IF;
    IF TG_OP <> 'DELETE' THEN
      PERFORM append_user_storage_delta(NEW.billed_to, new_bill);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION account_material_storage()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM adjust_user_storage_used(NEW.owner_user_id, NEW.size_bytes + NEW.thumbnail_bytes);
  ELSIF TG_OP = 'DELETE' THEN
    -- Material edits are ledger-backed. Keep deletion in the same ledger so
    -- a pending growth delta cannot be stranded above a clamped base counter.
    PERFORM append_user_storage_delta(OLD.owner_user_id, -(OLD.size_bytes + OLD.thumbnail_bytes));
  ELSIF OLD.owner_user_id IS DISTINCT FROM NEW.owner_user_id THEN
    PERFORM append_user_storage_delta(OLD.owner_user_id, -(OLD.size_bytes + OLD.thumbnail_bytes));
    PERFORM append_user_storage_delta(NEW.owner_user_id, NEW.size_bytes + NEW.thumbnail_bytes);
  ELSIF OLD.size_bytes + OLD.thumbnail_bytes <> NEW.size_bytes + NEW.thumbnail_bytes THEN
    PERFORM append_user_storage_delta(NEW.owner_user_id,
      NEW.size_bytes + NEW.thumbnail_bytes - OLD.size_bytes - OLD.thumbnail_bytes);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION account_editor_asset_storage()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_bytes bigint := 0;
  new_bytes bigint := 0;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.status = 'ready' THEN
    old_bytes := OLD.size_bytes + OLD.thumbnail_bytes;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.status = 'ready' THEN
    new_bytes := NEW.size_bytes + NEW.thumbnail_bytes;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.user_id IS DISTINCT FROM NEW.user_id THEN
    IF old_bytes <> 0 THEN
      PERFORM adjust_user_storage_used(OLD.user_id, -old_bytes);
    END IF;
    IF new_bytes <> 0 THEN
      PERFORM adjust_user_storage_used(NEW.user_id, new_bytes);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF old_bytes <> 0 THEN
      PERFORM adjust_user_storage_used(OLD.user_id, -old_bytes);
    END IF;
  ELSIF old_bytes <> new_bytes THEN
    PERFORM adjust_user_storage_used(NEW.user_id, new_bytes - old_bytes);
  END IF;
  RETURN NULL;
END;
$$;
