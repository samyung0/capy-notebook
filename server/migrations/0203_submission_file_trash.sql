-- Staff delete a member's submitted file from the Submission files tab (Epo
-- 2026-12-02): it goes to a trash no page lists for 30 days, where support can
-- restore it, then the trash sweep purges it. It stops counting on its maker's
-- bill at the delete (Claude's pick, left to it by Epo) and counts again if
-- restored: a billed submission charges its billed_to only while untrashed.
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
      old_bytes := OLD.size_bytes;
    ELSIF OLD.billed_to IS NOT NULL AND OLD.trashed_at IS NULL THEN
      old_bill := OLD.size_bytes;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.submission_position IS NULL THEN
      new_bytes := NEW.size_bytes;
    ELSIF NEW.billed_to IS NOT NULL AND NEW.trashed_at IS NULL THEN
      new_bill := NEW.size_bytes;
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
