/* The browser's note font is independent of the app style. The inline
   scripts in index.html and share.html put a saved pick on <html> before
   paint. Without one, tailwind.css uses Google Sans Flex Soft. */

export type NoteFont = 'fustat' | 'gsf' | 'system';

const NOTE_FONT_KEY = 'capy.noteFont';

export const DEFAULT_NOTE_FONT = 'gsf';

export function currentNoteFont(): NoteFont {
  const picked = document.documentElement.dataset.noteFont;
  if (picked === 'fustat' || picked === 'gsf' || picked === 'system')
    return picked;
  return DEFAULT_NOTE_FONT;
}

export function setNoteFont(font: NoteFont) {
  document.documentElement.dataset.noteFont = font;
  try {
    localStorage.setItem(NOTE_FONT_KEY, font);
  } catch {
    // Private windows may refuse storage; the pick still holds for the page.
  }
}
