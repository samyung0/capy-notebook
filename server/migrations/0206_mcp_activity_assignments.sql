-- MCP activity names assignments (todo-mcp.md §5 rows 22–26): the class
-- tools' reads and writes name the assignment they read or changed, a
-- member's attempt by its assignment.
ALTER TABLE mcp_activity DROP CONSTRAINT mcp_activity_item_kind_check;
ALTER TABLE mcp_activity ADD CONSTRAINT mcp_activity_item_kind_check
  CHECK (item_kind IN ('file', 'material', 'chat', 'topic', 'workspace', 'asset', 'assignment'));
