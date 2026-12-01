-- The MCP read log (todo-mcp.md §3, D21): one row per workspace an outside
-- agent's read touched, so the workspace's owner sees every MCP call in it next
-- to the write receipts. It shows and gates nothing (D9). Kept 30 days like the
-- receipts (D18): the API's minute sweep prunes older rows. A workspace's
-- delete, and an account purge (its connections go), take their rows.
CREATE TABLE mcp_read_log (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  workspace_id  text NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id text NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  -- The MCP tool name, such as list_files or download_file.
  tool          text NOT NULL CHECK (tool ~ '^[a-z_]{1,64}$'),
  -- The one item the read named (a file, a chat); NULL for a listing. No
  -- foreign key, so a row outlives the item it names.
  item_id       text CHECK (char_length(item_id) BETWEEN 1 AND 200),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- The owner's view, newest first.
CREATE INDEX mcp_read_log_workspace ON mcp_read_log (workspace_id, created_at DESC, id DESC);
CREATE INDEX mcp_read_log_created ON mcp_read_log (created_at);
-- The cascades from a purged user's connections.
CREATE INDEX mcp_read_log_connection ON mcp_read_log (connection_id);
