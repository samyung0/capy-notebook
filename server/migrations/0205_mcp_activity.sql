-- MCP activity (todo-mcp.md §3, D18, D21): what outside agents did, for a
-- workspace's owner (every call in the workspace) and for the user (their own
-- calls through one app). A read is one row per workspace it touched; a write
-- is one row, written once its call finished: what it changed, or unknown
-- after a failure that may have landed. The rows are for reference: written
-- off the response path, they show and gate nothing (D9; Epo 2026-12-02).
-- Kept 30 days (D18): the API's minute sweep prunes older rows, and with them
-- the MCP calls' agent_operations receipts. A workspace's delete, and an
-- account purge (its connections go), take their rows.
CREATE TABLE mcp_activity (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('read', 'write')),
  -- NULL only for a write outside workspaces, or an unknown one that named
  -- no workspace of the user's.
  workspace_id  text REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id text NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  -- The server-minted id of the tools/call (§4).
  call_id       text NOT NULL CHECK (call_id ~ '^mcall_[0-9a-f]{24}$'),
  -- The MCP tool name, such as list_files or save_topic.
  tool          text NOT NULL CHECK (tool ~ '^[a-z_]{1,64}$'),
  -- What a write did, such as create_topic or trash; NULL for a read.
  operation     text CHECK (operation ~ '^[a-z_]{1,64}$'),
  -- A write's: unknown after a failure that may have changed something.
  outcome       text NOT NULL DEFAULT 'succeeded' CHECK (outcome IN ('succeeded', 'unknown')),
  -- The one item the call named or made; NULL for a listing. No foreign key,
  -- so a row outlives the item it names.
  item_kind     text CHECK (item_kind IN ('file', 'material', 'chat', 'topic', 'workspace', 'asset')),
  item_id       text CHECK (char_length(item_id) BETWEEN 1 AND 200),
  -- The pages a page view (view_pages) showed, ascending; NULL otherwise.
  pages         int[] CHECK (cardinality(pages) >= 1 AND 1 <= ALL (pages)),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((item_kind IS NULL) = (item_id IS NULL)),
  CHECK ((kind = 'write') = (operation IS NOT NULL)),
  CHECK (kind = 'write' OR (workspace_id IS NOT NULL AND outcome = 'succeeded')),
  CHECK (kind = 'read' OR pages IS NULL)
);

-- The owner's view and the user's per-connection view, newest first; the
-- second also carries the cascades from a purged user's connections.
CREATE INDEX mcp_activity_workspace ON mcp_activity (workspace_id, created_at DESC, id DESC);
CREATE INDEX mcp_activity_connection ON mcp_activity (connection_id, created_at DESC, id DESC);
CREATE INDEX mcp_activity_created ON mcp_activity (created_at);

-- An MCP call's receipts have no conversation to cascade from: an internal
-- write route's with an MCP actor carries the MCP call id, and a trash or
-- restore route's is keyed by it as the request id. The sweep deletes them
-- after 30 days (D18).
CREATE INDEX agent_operations_mcp_created ON agent_operations (created_at)
  WHERE conversation_id IS NULL AND (call_id LIKE 'mcall\_%' OR id LIKE 'req\_%:mcall\_%');
