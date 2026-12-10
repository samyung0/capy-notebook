import * as Y from 'yjs';
import { DRAWABLE } from './boardCharacters.generated';

/** Whether a question's canvas may hold the code point `point`: a face of
 * the board's, or one of the server's that its picture falls back to, draws
 * it; right-to-left and complex scripts never (the table is
 * `collaboration-rs/crates/picture/scripts/fonts.py table`'s, as the
 * server's `picture::drawable`). */
export const drawable = (point: number) => {
  let lo = 0;
  let hi = DRAWABLE.length / 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (DRAWABLE[mid * 2 + 1] < point) lo = mid + 1;
    else hi = mid;
  }
  return lo < DRAWABLE.length / 2 && DRAWABLE[lo * 2] <= point;
};

/** The first character of `text` a canvas may not hold, or null. */
export const refusedIn = (text: string) => {
  for (const char of text) if (!drawable(char.codePointAt(0) ?? 0)) return char;
  return null;
};

/** The first character a record's stored values hold that a canvas may not
 * hold, or null: a text's characters (its formats left out, as the picture
 * draws none of them as text), each string, and what maps, arrays and plain
 * objects hold; a block's `sys:*` keys are BlockSuite's own. */
export const refusedValue = (value: unknown): string | null => {
  if (typeof value === 'string') return refusedIn(value);
  if (value instanceof Y.Text) return refusedIn(value.toString());
  if (value instanceof Y.Map) {
    for (const [key, held] of value.entries()) {
      if (key.startsWith('sys:')) continue;
      const char = refusedValue(held);
      if (char) return char;
    }
    return null;
  }
  const items =
    value instanceof Y.Array
      ? value.toArray()
      : Array.isArray(value)
        ? value
        : value && typeof value === 'object'
          ? Object.values(value)
          : [];
  for (const item of items) {
    const char = refusedValue(item);
    if (char) return char;
  }
  return null;
};
