-- Item banks become rows owned by people (Epo 2026-12-03,
-- todo-question-banks.md, Canvas's model): anyone makes and deletes banks of
-- their own, each account keeps one default bank ("My bank", no stored name,
-- never renamed or deleted), and a workspace reaches a bank only through a
-- share, which admits its owner and editor members as viewer or editor. A
-- bank shared by link admits whoever redeemed the link as a viewer; a public
-- one admits every signed-in account as a viewer and is listed on Explore. No
-- class owns a bank any more, so topics no longer live on bank questions.
CREATE TABLE item_banks (
  id          text PRIMARY KEY,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        text NOT NULL DEFAULT '' CHECK (char_length(name) <= 80),
  description text NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  is_default  boolean NOT NULL DEFAULT false,
  privacy     text NOT NULL DEFAULT 'private' CHECK (privacy IN ('private','link','public')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  -- Only the default bank goes without a name.
  CONSTRAINT item_banks_default_name CHECK (is_default = (name = ''))
);
CREATE UNIQUE INDEX item_banks_default_idx ON item_banks(user_id) WHERE is_default;
CREATE INDEX item_banks_user_idx ON item_banks(user_id);
CREATE INDEX item_banks_public_idx ON item_banks(privacy) WHERE privacy = 'public';

-- A workspace's owner and editor members reach a shared bank with its role.
CREATE TABLE item_bank_shares (
  bank_id      text NOT NULL REFERENCES item_banks(id) ON DELETE CASCADE,
  workspace_id text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role         text NOT NULL CHECK (role IN ('viewer','editor')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_id, workspace_id)
);
CREATE INDEX item_bank_shares_workspace_idx ON item_bank_shares(workspace_id);

-- Who opened a link bank's signed link (as material_link_grants, 0096). The
-- grants stand while the bank is link or public; going private clears them.
CREATE TABLE item_bank_link_grants (
  bank_id    text NOT NULL REFERENCES item_banks(id) ON DELETE CASCADE,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (bank_id, user_id)
);
CREATE INDEX item_bank_link_grants_user_idx ON item_bank_link_grants(user_id);

CREATE OR REPLACE FUNCTION clear_item_bank_link_grants()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM item_bank_link_grants WHERE bank_id = NEW.id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER item_banks_private_clears_link_grants
AFTER UPDATE ON item_banks
FOR EACH ROW WHEN (NEW.privacy = 'private' AND OLD.privacy <> 'private')
EXECUTE FUNCTION clear_item_bank_link_grants();
REVOKE EXECUTE ON FUNCTION clear_item_bank_link_grants() FROM PUBLIC;

-- Every account has its default bank from the start. Ids follow store.uid
-- (a prefix and ten hex digits), which share links sign.
CREATE OR REPLACE FUNCTION make_default_item_bank()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  INSERT INTO item_banks (id, user_id, is_default)
  VALUES ('ib_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10), NEW.id, true);
  RETURN NULL;
END;
$$;
CREATE TRIGGER users_make_default_item_bank
AFTER INSERT ON users
FOR EACH ROW EXECUTE FUNCTION make_default_item_bank();
REVOKE EXECUTE ON FUNCTION make_default_item_bank() FROM PUBLIC;

INSERT INTO item_banks (id, user_id, is_default)
SELECT 'ib_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10), id, true FROM users;

-- Each class bank that holds questions becomes a bank of the class's owner,
-- shared with the class to edit, so its staff keep what they had.
CREATE TEMP TABLE class_bank_map ON COMMIT DROP AS
SELECT w.id AS workspace_id, w.user_id,
  'ib_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 10) AS bank_id,
  left(w.name || ' bank', 80) AS name
FROM workspaces w
WHERE EXISTS (SELECT 1 FROM item_bank_questions q WHERE q.workspace_id = w.id);
INSERT INTO item_banks (id, user_id, name)
SELECT bank_id, user_id, name FROM class_bank_map;
INSERT INTO item_bank_shares (bank_id, workspace_id, role)
SELECT bank_id, workspace_id, 'editor' FROM class_bank_map;

ALTER TABLE item_bank_questions ADD COLUMN bank_id text REFERENCES item_banks(id) ON DELETE CASCADE;
UPDATE item_bank_questions q SET bank_id = b.id
FROM item_banks b WHERE b.user_id = q.user_id AND b.is_default;
UPDATE item_bank_questions q SET bank_id = m.bank_id
FROM class_bank_map m WHERE m.workspace_id = q.workspace_id;
UPDATE item_bank_questions SET question = question - 'topicIds' WHERE question ? 'topicIds';
ALTER TABLE item_bank_questions
  ALTER COLUMN bank_id SET NOT NULL,
  DROP CONSTRAINT item_bank_questions_bank_check,
  DROP COLUMN user_id,
  DROP COLUMN workspace_id;
CREATE INDEX item_bank_questions_bank_idx ON item_bank_questions(bank_id, created_at DESC, id DESC);
UPDATE item_banks b SET updated_at = q.latest
FROM (SELECT bank_id, max(updated_at) AS latest FROM item_bank_questions GROUP BY bank_id) q
WHERE q.bank_id = b.id;

-- Bank caps by plan (Epo 2026-12-03): Free owns 5 banks of 100 questions,
-- Pro 50 of 2,000. A bank's question cap is its owner's plan. An account or
-- bank already past its cap after a downgrade keeps everything and adds no
-- more. Shares stay 20 a bank on both plans (store.ItemBankSharesPerBank).
ALTER TABLE plan_limits
  ADD COLUMN item_banks_per_user int,
  ADD COLUMN questions_per_item_bank int;
UPDATE plan_limits SET
  item_banks_per_user = CASE plan_tier WHEN 'free' THEN 5 WHEN 'pro' THEN 50 END,
  questions_per_item_bank = CASE plan_tier WHEN 'free' THEN 100 WHEN 'pro' THEN 2000 END;
ALTER TABLE plan_limits
  ALTER COLUMN item_banks_per_user SET NOT NULL,
  ALTER COLUMN questions_per_item_bank SET NOT NULL,
  ADD CONSTRAINT plan_limits_item_banks_per_user_check CHECK (item_banks_per_user > 0),
  ADD CONSTRAINT plan_limits_questions_per_item_bank_check CHECK (questions_per_item_bank > 0);

DO $grant$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'capy_ops') THEN
    GRANT SELECT (item_banks_per_user, questions_per_item_bank) ON plan_limits TO capy_ops;
  END IF;
END
$grant$;

-- Explore lists by date and name and shows no clone counts (Epo 2026-12-03,
-- "i dont want to promote cloning"), and nothing else read the counters, so
-- they go with the trigger that cleaned them up after a source's deletion.
-- Clone and deletion fences stay in Go (lockCloneSources).
DROP TRIGGER workspaces_clone_count_cleanup ON workspaces;
DROP TRIGGER materials_clone_count_cleanup ON materials;
DROP FUNCTION cleanup_clone_count_trigger();
DROP TABLE workspace_clone_counts, material_clone_counts;

-- Covers (Epo 2026-12-05, "Cards and banners"): a bank, quiz or flashcard set
-- takes card art as a workspace does (migration 0068); NULL is none, the
-- item's default look. The shape is package cover's, checked by the API. Only
-- quizzes and flashcard sets of the materials take one. Kept here while 0211
-- is branch-local, since the banks it covers are new in it.
ALTER TABLE item_banks ADD COLUMN cover jsonb;
ALTER TABLE materials
  ADD COLUMN cover jsonb,
  ADD CONSTRAINT materials_cover_kind_check CHECK (cover IS NULL OR kind IN ('quiz','flashcards'));

-- An image cover names an uploaded image, an editor asset of purpose 'cover'
-- owned by its item: a workspace's (workspace_id alone), a material's
-- (material_id, and its workspace) or a bank's (item_bank_id, new here). The
-- uploader pays and the row follows its item's deletion, as other editor
-- assets do; replacing or removing the cover deletes it.
ALTER TABLE editor_assets
  ADD COLUMN item_bank_id text REFERENCES item_banks(id) ON DELETE CASCADE,
  ADD CONSTRAINT editor_assets_id_item_bank_key UNIQUE (id, item_bank_id),
  ADD CONSTRAINT editor_assets_item_bank_cover_check CHECK (
    item_bank_id IS NULL OR (purpose = 'cover' AND workspace_id IS NULL AND material_id IS NULL
      AND assignment_id IS NULL AND bank_question_id IS NULL)),
  DROP CONSTRAINT editor_assets_owner_check,
  ADD CONSTRAINT editor_assets_owner_check CHECK (
    workspace_id IS NOT NULL OR material_id IS NOT NULL OR assignment_id IS NOT NULL
      OR bank_question_id IS NOT NULL OR item_bank_id IS NOT NULL),
  DROP CONSTRAINT editor_assets_purpose_check,
  ADD CONSTRAINT editor_assets_purpose_check
    CHECK (purpose IN ('image','audio','pdf','file','board','cover')),
  DROP CONSTRAINT editor_assets_size_check,
  ADD CONSTRAINT editor_assets_size_check CHECK (
    (purpose IN ('image','cover') AND size_bytes <= 20971520) OR
    (purpose='audio' AND size_bytes <= 104857600) OR
    (purpose='pdf' AND size_bytes <= 52428800) OR
    (purpose='file' AND size_bytes <= 104857600) OR
    (purpose='board' AND size_bytes <= 409600)
  );
CREATE INDEX editor_assets_item_bank_idx ON editor_assets(item_bank_id) WHERE item_bank_id IS NOT NULL;

-- A bank cover's upload names the bank, and deleting its pending asset takes
-- the reservation with it, as the (asset_id, material_id) key does (0048).
ALTER TABLE upload_sessions
  ADD COLUMN item_bank_id text REFERENCES item_banks(id) ON DELETE CASCADE,
  ADD CONSTRAINT upload_sessions_asset_item_bank_fkey
    FOREIGN KEY (asset_id, item_bank_id) REFERENCES editor_assets(id, item_bank_id) ON DELETE CASCADE,
  DROP CONSTRAINT upload_sessions_scope_check,
  ADD CONSTRAINT upload_sessions_scope_check CHECK (
    CASE WHEN target = 'editor_asset'
      THEN workspace_id IS NOT NULL OR material_id IS NOT NULL OR item_bank_id IS NOT NULL
      ELSE material_id IS NULL AND item_bank_id IS NULL AND (workspace_id IS NOT NULL OR topic_id IS NULL)
    END);
-- Deleting a bank finds its open uploads by it (upload_sessions_material_idx, 0048).
CREATE INDEX upload_sessions_item_bank_idx
  ON upload_sessions(item_bank_id) WHERE item_bank_id IS NOT NULL;

-- MCP activity names a question bank (todo-question-banks-mcp.md §5 item 5):
-- an outside agent's bank writes, which sit in no workspace.
ALTER TABLE mcp_activity DROP CONSTRAINT mcp_activity_item_kind_check;
ALTER TABLE mcp_activity ADD CONSTRAINT mcp_activity_item_kind_check
  CHECK (item_kind IN ('file', 'material', 'chat', 'topic', 'workspace', 'asset', 'assignment', 'item_bank'));
