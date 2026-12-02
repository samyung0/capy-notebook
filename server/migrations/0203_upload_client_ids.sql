-- A browser source upload carries a client id built from its destination,
-- name, size and last-modified time (Epo 2026-12-02): adding the same file to
-- the same place again finds its session, so a lost answer never makes a
-- second file. One live id per uploader; a reuse past its window clears it.
ALTER TABLE upload_sessions ADD COLUMN client_upload_id text
  CHECK (client_upload_id ~ '^[A-Za-z0-9_-]{16,128}$');
CREATE UNIQUE INDEX upload_sessions_client_upload_uidx
  ON upload_sessions(created_by, client_upload_id) WHERE client_upload_id IS NOT NULL;
-- The open-upload cap counts an uploader's pending sessions.
CREATE INDEX upload_sessions_open_by_uploader_idx
  ON upload_sessions(created_by) WHERE status = 'pending';
