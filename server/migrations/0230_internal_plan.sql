-- The Internal plan for developers' own accounts (Epo 2026-12-28): larger
-- storage and count limits, Pro's credits. Only SQL grants it
-- (scripts/uat/internal-plan.sh). users.plan_override wins over any
-- subscription, and Stripe's projection never writes it; NULL is the
-- account's own plan.
--
-- The plan's limits row is not seeded here: a release from before this
-- migration refuses to start on a plan it does not know, and Deploy ingest
-- restores one when it fails. deploy/internal-plan.sql adds the row once the
-- API, Ops and the ingest host all run this code, and the foreign key refuses a
-- grant before that. A database that has the row needs a value in it from any
-- later plan_limits column.
--
-- users is altered first: the running ingest worker reads users, then
-- plan_limits, so the other order could deadlock with it.
ALTER TABLE users
  ADD COLUMN plan_override text REFERENCES plan_limits(plan_tier)
    CHECK (plan_override = 'internal');

ALTER TABLE plan_limits
  DROP CONSTRAINT plan_limits_plan_tier_check,
  ADD CONSTRAINT plan_limits_plan_tier_check CHECK (plan_tier IN ('free', 'pro', 'internal'));

-- A grant can reopen a full or frozen account, so its open rooms reconnect
-- through the access check, as they do when a plan is bought. Taking it away
-- tells nobody, as a lapse does not.
CREATE TRIGGER users_plan_override_granted
AFTER UPDATE OF plan_override ON users
FOR EACH ROW
WHEN (OLD.plan_override IS NULL AND NEW.plan_override IS NOT NULL)
EXECUTE FUNCTION user_acl_eviction_trigger();

DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capy_ops') THEN
    GRANT SELECT (plan_override) ON users TO capy_ops;
  END IF;
END
$grant$;
