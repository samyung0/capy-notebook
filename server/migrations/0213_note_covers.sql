-- A note takes a cover as a quiz or flashcard set does (Epo 2026-12-08,
-- "Build, notes get banners"): its page shows it as a banner, and its card
-- like theirs. Image covers are cover uploads of the note's own (0211).
ALTER TABLE materials
  DROP CONSTRAINT materials_cover_kind_check,
  ADD CONSTRAINT materials_cover_kind_check CHECK (cover IS NULL OR kind IN ('note','quiz','flashcards'));
