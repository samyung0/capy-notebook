-- Presentation belongs to the file, independent of its CMV bytes and thumbnail.
ALTER TABLE upload_sessions ADD COLUMN film_display jsonb
    CHECK (film_display IS NULL OR kind = 'film');
ALTER TABLE files ADD COLUMN film_display jsonb
    CHECK (film_display IS NULL OR kind = 'film');

-- Refresh the workspace file list for other readers of an embedded film.
DROP TRIGGER files_tree_notify_after ON files;
CREATE TRIGGER files_tree_notify_after
AFTER INSERT OR DELETE OR UPDATE OF workspace_id, topic_id, position, name, kind, size_bytes,
  status, indexed, blob_path, revision, trashed_at, thumbnail_key, preview, hidden, film_display ON files
FOR EACH ROW EXECUTE FUNCTION notify_workspace_tree('files');
