-- Disposable mixed benchmark only. Provision users via setup with MIXED_WS.
-- psql -XqAt -v first=0 -v users=1500 -f classrooms.sql >classes.json
-- Keep the workspace's personal kind so editors can study as well as draw.
\set ON_ERROR_STOP on
BEGIN;
SET LOCAL search_path = pg_temp, public;
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_class WHERE oid=to_regclass('public.bench_paths_1218') AND relkind='r') THEN
        RAISE EXCEPTION 'Refusing classroom fixtures without the disposable database sentinel';
    END IF;
END $$;

CREATE TEMP TABLE run_range (
    start_id int CHECK (start_id>=0),
    users int CHECK (users>0 AND users%30=0 AND start_id+users<=1000000)
) ON COMMIT DROP;
INSERT INTO run_range VALUES (:'first'::int, :'users'::int);

-- A seed owner and the next 29 accounts form one classroom. Use a single
-- stable target for each kind, even if later visits rename the same note.
CREATE TEMP TABLE classrooms (
    first_id int PRIMARY KEY,
    workspace text NOT NULL UNIQUE,
    note text NOT NULL,
    quiz text NOT NULL,
    flashcards text NOT NULL,
    canvas text NOT NULL
) ON COMMIT DROP;
INSERT INTO classrooms
SELECT i, w.id,
    (SELECT id FROM materials WHERE workspace_id=w.id AND kind='note' AND trashed_at IS NULL AND NOT hidden ORDER BY created_at,id LIMIT 1),
    (SELECT id FROM materials WHERE workspace_id=w.id AND kind='quiz' AND trashed_at IS NULL ORDER BY created_at,id LIMIT 1),
    (SELECT id FROM materials WHERE workspace_id=w.id AND kind='flashcards' AND trashed_at IS NULL AND NOT hidden ORDER BY created_at,id LIMIT 1),
    (SELECT id FROM materials WHERE canvas_workspace_id=w.id AND owner_user_id=w.user_id AND kind='canvas' AND trashed_at IS NULL ORDER BY created_at,id LIMIT 1)
FROM run_range r CROSS JOIN LATERAL generate_series(r.start_id,r.start_id+r.users-1,30) i
LEFT JOIN LATERAL (
    SELECT id,user_id FROM workspaces
    WHERE user_id='user_lt'||lpad(i::text,6,'0') AND name='Biology' AND kind='personal'
    ORDER BY created_at,id LIMIT 1
) w ON true;

INSERT INTO workspace_members(workspace_id,user_id,role)
SELECT workspace,'user_lt'||lpad((first_id+n)::text,6,'0'),'editor'
FROM classrooms CROSS JOIN generate_series(1,29) n
ON CONFLICT (workspace_id,user_id) DO NOTHING;

DO $$
BEGIN
    IF EXISTS (
        SELECT FROM classrooms c CROSS JOIN generate_series(0,29) n
        LEFT JOIN workspace_members m ON m.workspace_id=c.workspace
            AND m.user_id='user_lt'||lpad((c.first_id+n)::text,6,'0')
        WHERE m.role IS DISTINCT FROM CASE WHEN n=0 THEN 'owner' ELSE 'editor' END
    ) THEN
        RAISE EXCEPTION 'Unexpected membership, refusing to override permissions';
    END IF;
END $$;
-- Setup creates a private quiz in Biology. Make that fixture visible to the group.
UPDATE materials m SET hidden=false FROM classrooms c WHERE m.id=c.quiz AND m.hidden;
UPDATE materials m SET canvas_shared=true FROM classrooms c
WHERE m.id=c.canvas AND NOT m.canvas_shared;
SELECT json_agg(c ORDER BY first_id) FROM classrooms c;
COMMIT;
