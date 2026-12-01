-- Students' submitted work is billed to whoever made the assignment (Epo
-- 2026-12-01): a class Assignment's or graded quiz's submitted files and canvas
-- answers go as a whole onto its maker's storage once it is billed, at its due
-- date or at a hand close if earlier, and stay there until it is deleted;
-- work submitted later is billed as it is submitted. Typed answers, staff's
-- marked copies and work not yet submitted stay free.
--
-- assignments.bill_to pays: its maker from insert (a draft's maker, whoever
-- publishes it), the class owner once the maker leaves or is removed, nobody once
-- that account is purged (PurgeUser clears it; the foreign keys set null).
-- assignments.billed_at is when the bill landed, stamped once by a hand close
-- or by the sweep as it sees the due date pass, never cleared: reopening or a
-- later due date keeps it. Each billed row names its payer in billed_to, so
-- every cascade gives back exactly what it charged, through the deltas.
ALTER TABLE assignments
  ADD COLUMN bill_to   text REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN billed_at timestamptz;
CREATE INDEX assignments_bill_to_idx ON assignments(bill_to) WHERE bill_to IS NOT NULL;
-- The sweep's: published ones still to bill, and billed ones still open.
CREATE INDEX assignments_unbilled_idx ON assignments(due_at) WHERE billed_at IS NULL AND NOT draft;
CREATE INDEX assignments_open_billed_idx ON assignments(billed_at) WHERE closed_at IS NULL AND billed_at IS NOT NULL;

ALTER TABLE files ADD COLUMN billed_to text REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT files_billed_submission CHECK (billed_to IS NULL OR submission_position IS NOT NULL);
CREATE INDEX files_billed_to_idx ON files(billed_to) WHERE billed_to IS NOT NULL;
ALTER TABLE drawings ADD COLUMN billed_to text REFERENCES users(id) ON DELETE SET NULL,
  ADD CONSTRAINT drawings_billed_assignment CHECK (billed_to IS NULL OR assignment);
CREATE INDEX drawings_billed_to_idx ON drawings(billed_to) WHERE billed_to IS NOT NULL;

-- A delta for an account whose counter row exists no longer passes through
-- ensure_user_storage_row: its INSERT ... ON CONFLICT waits on any open update
-- of that row, and bills write the maker's deltas while members hold the
-- assignment shared (a purge or a reconcile holding the maker's counter then
-- reaches the assignment: a deadlock). A plain read waits on nothing.
CREATE OR REPLACE FUNCTION append_user_storage_delta(p_user_id text, p_delta bigint)
RETURNS void
LANGUAGE plpgsql
AS $$
BEGIN
  IF p_delta = 0 THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM users WHERE id = p_user_id) THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM user_storage WHERE user_id = p_user_id) THEN
    PERFORM ensure_user_storage_row(p_user_id);
  END IF;
  INSERT INTO user_storage_deltas (user_id, delta_bytes)
  VALUES (p_user_id, p_delta);
END;
$$;

-- A file outside any submission is its uploader's (files.user_id, adjusted in
-- place as before); a submission's is its billed_to's once billed, through the
-- deltas, which take no counter lock, so a bill's cascade keeps no lock order.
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
    ELSIF OLD.billed_to IS NOT NULL THEN
      old_bill := OLD.size_bytes;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF NEW.submission_position IS NULL THEN
      new_bytes := NEW.size_bytes;
    ELSIF NEW.billed_to IS NOT NULL THEN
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

-- A practice drawing is the person attempting's; an assignment's is its
-- billed_to's once billed, else nobody's.
CREATE OR REPLACE FUNCTION account_drawing_storage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    PERFORM append_user_storage_delta(CASE WHEN OLD.assignment THEN OLD.billed_to ELSE OLD.user_id END,
      -(OLD.board_bytes + OLD.image_bytes + OLD.picture_bytes));
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    PERFORM append_user_storage_delta(CASE WHEN NEW.assignment THEN NEW.billed_to ELSE NEW.user_id END,
      NEW.board_bytes + NEW.image_bytes + NEW.picture_bytes);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER drawings_storage_after ON drawings;
CREATE TRIGGER drawings_storage_after
AFTER INSERT OR UPDATE OF user_id, board_bytes, image_bytes, picture_bytes, billed_to OR DELETE ON drawings
FOR EACH ROW EXECUTE FUNCTION account_drawing_storage();

-- The bill lands, or moves to another payer: every submitted row of the
-- assignment takes it. Submitted: an attempt's files and drawings once the
-- attempt is submitted, a hand-in's files once its member handed in.
CREATE FUNCTION bill_assignment_work() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payer text := CASE WHEN NEW.billed_at IS NOT NULL THEN NEW.bill_to END;
BEGIN
  UPDATE files f SET billed_to = payer FROM attempts t
   WHERE t.assignment_id = NEW.id AND t.submitted_at IS NOT NULL AND f.attempt_id = t.id
     AND f.billed_to IS DISTINCT FROM payer;
  UPDATE files f SET billed_to = payer
   WHERE f.hand_in_assignment_id = NEW.id AND f.billed_to IS DISTINCT FROM payer
     AND EXISTS (SELECT 1 FROM assignment_done d WHERE d.assignment_id = NEW.id AND d.user_id = f.user_id);
  UPDATE drawings d SET billed_to = payer FROM attempts t
   WHERE t.assignment_id = NEW.id AND t.submitted_at IS NOT NULL AND d.attempt_id = t.id
     AND d.billed_to IS DISTINCT FROM payer;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION bill_assignment_work() FROM PUBLIC;
CREATE TRIGGER assignments_bill_after
AFTER UPDATE OF billed_at, bill_to ON assignments
FOR EACH ROW
WHEN (OLD.billed_at IS DISTINCT FROM NEW.billed_at OR OLD.bill_to IS DISTINCT FROM NEW.bill_to)
EXECUTE FUNCTION bill_assignment_work();

-- Work submitted after the bill is billed as it is submitted. The share lock
-- waits out a bill in flight, whose own statements then see this submission;
-- the writers take it first (lockAttemptWorkspaceTx, lockHandInTx), before the
-- attempt, as staff hold the assignment before its attempts.
CREATE FUNCTION bill_submitted_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payer text;
BEGIN
  SELECT CASE WHEN billed_at IS NOT NULL THEN bill_to END INTO payer
    FROM assignments WHERE id = NEW.assignment_id FOR SHARE;
  IF payer IS NOT NULL THEN
    UPDATE files SET billed_to = payer WHERE attempt_id = NEW.id;
    UPDATE drawings SET billed_to = payer WHERE attempt_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION bill_submitted_attempt() FROM PUBLIC;
CREATE TRIGGER attempts_bill_after
AFTER UPDATE OF submitted_at ON attempts
FOR EACH ROW
WHEN (NEW.assignment_id IS NOT NULL AND OLD.submitted_at IS NULL AND NEW.submitted_at IS NOT NULL)
EXECUTE FUNCTION bill_submitted_attempt();

CREATE FUNCTION bill_handed_in() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  payer text;
BEGIN
  SELECT CASE WHEN billed_at IS NOT NULL THEN bill_to END INTO payer
    FROM assignments WHERE id = NEW.assignment_id FOR SHARE;
  IF payer IS NOT NULL THEN
    UPDATE files SET billed_to = payer
     WHERE hand_in_assignment_id = NEW.assignment_id AND user_id = NEW.user_id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION bill_handed_in() FROM PUBLIC;
CREATE TRIGGER assignment_done_bill_after
AFTER INSERT ON assignment_done
FOR EACH ROW EXECUTE FUNCTION bill_handed_in();
