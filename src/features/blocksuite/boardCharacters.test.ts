import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { SYMBOLS } from '@/features/graph/tools';
import { refusedIn, refusedValue } from './boardCharacters';

it('a canvas holds Latin, accented Latin, Greek, Cyrillic, symbols, CJK and emoji', () => {
  for (const text of [
    'Plain text, café — “quoted” 1/2',
    'Zażółć gęślą jaźń; Çağrı, ığdır, şükür; Őrült ₹ ₺',
    'αβγ ΔΘΣΩ',
    'Привет, мир',
    '≤ ≥ ≠ ≈ ∞ √ → ⇒ ∑ ∫ ∀ ∃ ∈ ℝ',
    '中文：繁體與简体，日本語のカタカナ、한국어',
    '😀 🎉 👩‍💻 🇯🇵 1️⃣ ❤️',
    'tab\tand\nlines\u200B',
    SYMBOLS.join(''),
  ])
    expect(refusedIn(text)).toBeNull();
});

it('a canvas refuses right-to-left and complex scripts by their first character', () => {
  expect(refusedIn('ok שלום')).toBe('ש');
  expect(refusedIn('سلام')).toBe('س');
  expect(refusedIn('नमस्ते')).toBe('न');
  expect(refusedIn('สวัสดี')).toBe('ส');
  expect(refusedIn('a\u202Eb')).toBe('\u202E');
});

it("a board's records are checked in their texts, strings and nested values, never BlockSuite's own keys", () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap<Y.Map<unknown>>('blocks');
  const paragraph = new Y.Map<unknown>();
  blocks.set('p', paragraph);
  paragraph.set('sys:flavour', 'affine:paragraph');
  paragraph.set('sys:id', 'שלום');
  const text = new Y.Text('中文 αβγ 😀');
  paragraph.set('prop:text', text);
  expect(refusedValue(blocks)).toBeNull();

  text.insert(0, 'سلام ');
  expect(refusedValue(blocks)).toBe('س');
  text.delete(0, 5);
  paragraph.set('prop:caption', { lines: ['fine', 'ไทย'] });
  expect(refusedValue([paragraph])).toBe('ไ');
});
