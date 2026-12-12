-- A queued draft may publish only the revision the teacher asked for.
-- A queue left by an older API has no known revision and must be retried.
ALTER TABLE assignments ADD COLUMN publishing_revision bigint;

-- A frozen board has no object path. Its immutable source id identifies
-- repeat copies within an assignment and survives deletion of the source.
ALTER TABLE editor_assets ADD COLUMN frozen_board_source_id text;
CREATE INDEX editor_assets_frozen_board_idx ON editor_assets (assignment_id, frozen_board_source_id)
  WHERE frozen_board_source_id IS NOT NULL;

-- Keep 0215's accounting helpers private, as for account_blob_refs.
REVOKE EXECUTE ON FUNCTION blob_ref_moved(text, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION account_drawing_blob_refs() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION account_editor_asset_blob_refs() FROM PUBLIC;
