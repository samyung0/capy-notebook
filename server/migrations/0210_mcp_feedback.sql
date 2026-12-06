-- Feedback an outside agent sends Capy's developers through MCP's
-- send_feedback (Epo 2026-12-03): plain text of 1 to 5,000 characters, kept
-- until the account is deleted. At most 20 of a user's wait for the digest,
-- which runs at start and every 4 hours, emails the unsent ones to
-- SUPPORT_EMAIL and stamps emailed_at.
CREATE TABLE mcp_feedback (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connection_id text NOT NULL REFERENCES mcp_connections(id) ON DELETE CASCADE,
  message       text NOT NULL CHECK (char_length(message) BETWEEN 1 AND 5000),
  created_at    timestamptz NOT NULL DEFAULT now(),
  emailed_at    timestamptz
);

-- The digest's queue; a user's waiting count and the purge; the cascade from
-- a purged user's connections.
CREATE INDEX mcp_feedback_unsent ON mcp_feedback (created_at, id) WHERE emailed_at IS NULL;
CREATE INDEX mcp_feedback_user ON mcp_feedback (user_id, created_at);
CREATE INDEX mcp_feedback_connection ON mcp_feedback (connection_id);
