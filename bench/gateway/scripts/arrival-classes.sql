-- Disposable arrival comparison, after setup and seed-library.
-- In each triple, a class owner shares Biology with a viewer. The third
-- user keeps only personal workspaces. Run once before cloning the seed.
\set ON_ERROR_STOP on
BEGIN;
DO $$
BEGIN
    IF to_regclass('public.bench_paths_1218') IS NULL THEN
        RAISE EXCEPTION 'Missing disposable database sentinel';
    END IF;
END $$;
CREATE TEMP TABLE arrival_classes (
    workspace text PRIMARY KEY,
    viewer text UNIQUE NOT NULL
) ON COMMIT DROP;
INSERT INTO arrival_classes
SELECT w.id, 'user_lt'||lpad((i+1)::text,6,'0')
FROM generate_series(4,3003,3) i
JOIN workspaces w ON w.user_id='user_lt'||lpad(i::text,6,'0')
    AND w.name='Biology' AND w.kind='personal';
DO $$
BEGIN
    IF (SELECT count(*) FROM arrival_classes) <> 1000 THEN
        RAISE EXCEPTION 'Expected 1000 classes for 3000 accounts starting at 4';
    END IF;
END $$;
UPDATE workspaces SET kind='class' WHERE id IN (SELECT workspace FROM arrival_classes);
INSERT INTO workspace_members(workspace_id,user_id,role)
SELECT workspace,viewer,'viewer' FROM arrival_classes;
-- Include hidden and visible study items on the same shared lists.
UPDATE materials SET hidden=true WHERE kind='quiz' AND workspace_id IN (SELECT workspace FROM arrival_classes);
COMMIT;
