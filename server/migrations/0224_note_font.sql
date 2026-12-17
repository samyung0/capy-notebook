-- Existing notes use the default reading font until an editor chooses one.
ALTER TABLE materials ADD COLUMN note_font text
    CHECK (note_font IS NULL OR (kind = 'note' AND note_font IN ('gsf', 'fustat', 'system')));
