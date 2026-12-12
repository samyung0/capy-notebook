/* The note text font, a per-browser pick in Plate settings: Google Sans Flex
   Soft, Fustat or the system font (a note's gaps are the same in all three
   since 2026-11-10). Without a pick the style decides (capy → gsf,
   notion → system). The pick lives in its own localStorage key so the head
   scripts in index.html and share.html can put it on <html data-note-font>
   before first paint; tailwind.css reads that attribute. */

export type NoteFont = 'fustat' | 'gsf' | 'system';

const NOTE_FONT_KEY = 'capy.noteFont';

/** The style's default note font when no pick is stored. */
export function defaultNoteFont(style: string | undefined): NoteFont {
  return style === 'notion' ? 'system' : 'gsf';
}

/** What notes show now: the stored pick, else the style's own font. */
export function currentNoteFont(style: string | undefined): NoteFont {
  const picked = document.documentElement.dataset.noteFont;
  if (picked === 'fustat' || picked === 'gsf' || picked === 'system')
    return picked;
  return defaultNoteFont(style);
}

export function setNoteFont(font: NoteFont) {
  document.documentElement.dataset.noteFont = font;
  try {
    localStorage.setItem(NOTE_FONT_KEY, font);
  } catch {
    // Private windows may refuse storage; the pick still holds for the page.
  }
}
