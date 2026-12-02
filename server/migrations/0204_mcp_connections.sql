-- MCP connections (todo-mcp.md §3, phase 0): an outside agent's OAuth client
-- a user let act as them through /mcp. The gateway reads the newest row for a
-- user and client on every MCP request; a revoked row, or one unused for 30
-- days (D22), refuses the call. Reconnecting makes a new row and the older one
-- stays as history. Account purge deletes the rows.
CREATE TABLE mcp_connections (
  id              text PRIMARY KEY,
  user_id         text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The OAuth client id Clerk put in the token: a metadata document's URL
  -- (CIMD) or the id Clerk issued at registration (DCR).
  client_id       text NOT NULL CHECK (char_length(client_id) BETWEEN 1 AND 2048),
  -- The client's own name and logo from its metadata; unknown until read.
  client_name     text CHECK (char_length(client_name) <= 200),
  client_logo_url text CHECK (char_length(client_logo_url) <= 2048),
  registration    text NOT NULL CHECK (registration IN ('cimd', 'dcr')),
  scopes          text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 2),
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz NOT NULL DEFAULT now(),
  revoked_at      timestamptz
);

CREATE INDEX mcp_connections_user_client ON mcp_connections (user_id, client_id, created_at DESC);
