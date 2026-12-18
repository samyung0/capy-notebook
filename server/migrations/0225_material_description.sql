ALTER TABLE materials ADD COLUMN description text NOT NULL DEFAULT ''
    CHECK (char_length(description) <= 500);
