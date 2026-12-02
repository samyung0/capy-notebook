-- An assignment drawing's kept marking picture is charged to no one (Epo
-- 2026-12-02, "picture: 420kb seems quite large, i guess not billed for
-- now"): the maker's bill (migration 0202) takes an assignment drawing's board
-- and pasted pictures, and leaves its image_bytes out. A practice drawing is
-- still charged whole to the member attempting.
CREATE OR REPLACE FUNCTION account_drawing_storage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM append_user_storage_delta(CASE WHEN OLD.assignment THEN OLD.billed_to ELSE OLD.user_id END,
      -(OLD.board_bytes + OLD.picture_bytes + CASE WHEN OLD.assignment THEN 0 ELSE OLD.image_bytes END));
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM append_user_storage_delta(CASE WHEN NEW.assignment THEN NEW.billed_to ELSE NEW.user_id END,
      NEW.board_bytes + NEW.picture_bytes + CASE WHEN NEW.assignment THEN 0 ELSE NEW.image_bytes END);
  END IF;
  RETURN NULL;
END;
$$;

-- Gives back the pictures already billed under 0202, so a later update or
-- delete, which now takes none off, leaves each bill exact.
SELECT append_user_storage_delta(billed_to, -sum(image_bytes)::bigint)
  FROM drawings
 WHERE assignment AND billed_to IS NOT NULL AND image_bytes > 0
 GROUP BY billed_to;
