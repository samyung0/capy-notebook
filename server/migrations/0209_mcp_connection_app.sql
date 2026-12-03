-- The official app a connection's client is, recognised only from what a
-- client cannot fake: its CIMD client id URL, or DCR redirect URIs only that
-- app receives codes at (mcpserver/clients.go), never its own name. Null when
-- it is none of them or its metadata was not read. A reconnect copies it.
ALTER TABLE mcp_connections ADD COLUMN client_app text
  CHECK (client_app IN ('claude', 'claude_code', 'chatgpt', 'codex', 'vscode', 'cursor', 'zed'));
