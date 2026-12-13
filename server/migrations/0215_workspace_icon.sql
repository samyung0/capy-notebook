-- Keep the chosen catalog icon when the artwork's payer removes their image.
ALTER TABLE workspaces ADD COLUMN icon_asset_id text REFERENCES editor_assets(id) ON DELETE SET NULL;
CREATE INDEX workspaces_icon_asset ON workspaces(icon_asset_id) WHERE icon_asset_id IS NOT NULL;
