import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { SYMBOLS } from '@/features/graph/tools';
import { getLocale, m } from '@/i18n';
import type { Finding } from './serverDrawn';

/* The rules of a board the server may draw (todo-canvas-picture-renderer.md
   §12): one module, its refusals in the words they had before it. */

getLocale();
const loadKatex = vi.hoisted(() =>
  vi.fn(async () => (await import('katex')).default)
);
vi.mock('@/features/graph/formula', () => ({ loadKatex }));
const { inlineFormulas } = await import('./boardLatex');
const {
  boardItems,
  COUNTED_KINDS,
  cardOf,
  findings,
  formulaRefusal,
  isServerDrawn,
  PICTURE_KINDS,
  PICTURES_MAX,
  pictureAddRefusal,
  picturesRefusal,
  refusal,
  refusedIn,
  refusedValue,
  tooManyPictures,
} = await import('./serverDrawn');

const SOURCE = /\.tsx?$/;
const TEST_OR_GENERATED = /\.(test|generated)\.tsx?$/;
// The module's messages and the character table, said anywhere but in it.
const SAID =
  /m\.drawing_(board_character_refused|board_formula_too_long|board_formula_error|pictures_too_many|pictures_and_films_too_many|sample_no_pictures)\b|boardCharacters\.generated/;
const IMPORTS_MODULE = /from '(\.\/|@\/features\/blocksuite\/)serverDrawn'/;

it('the server draws a question canvas and a drawn sample, never an answer', () => {
  expect(isServerDrawn({ canvas: true, sample: false })).toBe(true);
  expect(isServerDrawn({ canvas: false, sample: true })).toBe(true);
  expect(isServerDrawn({ canvas: false, sample: false })).toBe(false);
});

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

const katexReads = async (latex: string) =>
  (await import('katex')).default.renderToString(latex, { throwOnError: true });

it("a formula's rule: its length in UTF-16 units, its characters when asked, then what KaTeX reads", async () => {
  const check = (latex: string, characters = true) =>
    formulaRefusal(latex, { characters, read: katexReads });
  expect(await check('\\frac{1}{2}bh')).toBeNull();
  // An empty one draws nothing and passes (Epo 2026-12-11).
  expect(await check('')).toBeNull();
  expect(await check('\\frac{1}{')).toBe(m.drawing_board_formula_error());
  expect(await check('x'.repeat(2001))).toBe(
    m.drawing_board_formula_too_long()
  );
  expect(await check('\\text{שלום}')).toBe(
    m.drawing_board_character_refused({ char: 'ש' })
  );
  // Characters are asked for on a board the server draws only (Epo
  // 2026-12-11); KaTeX reads Hebrew in \text.
  expect(await check('\\text{שלום}', false)).toBeNull();
  // Every formula counts UTF-16 units, as the server's picture (Epo
  // 2026-12-11): 1,000 emoji fit, 1,001 do not.
  expect(await check('\u{1F600}'.repeat(1000))).toBeNull();
  expect(await check('\u{1F600}'.repeat(1001))).toBe(
    m.drawing_board_formula_too_long()
  );
});

it('a board holds at most 10 picture blocks, and a drawn sample none of its own', () => {
  const canvas = { canvas: true, sample: false };
  const answer = { canvas: false, sample: false };
  const sample = { canvas: false, sample: true };
  expect(PICTURES_MAX).toBe(10);
  expect(PICTURE_KINDS).toEqual(['affine:image']);
  // The count reads the rows' `counts`, as collab's does.
  expect(COUNTED_KINDS).toEqual(['affine:image']);
  expect(pictureAddRefusal(9, canvas)).toBeNull();
  // A board the server draws counts pictures and films together; a
  // student's answer, which never holds a film, says pictures (Epo
  // 2026-12-11).
  expect(pictureAddRefusal(10, canvas)).toBe(
    'A drawing can hold at most 10 pictures and films. Remove one to add another.'
  );
  expect(pictureAddRefusal(10, answer)).toBe(
    'A drawing can hold at most 10 pictures. Remove one to add another.'
  );
  expect(pictureAddRefusal(0, sample)).toBe(m.drawing_sample_no_pictures());
  expect(picturesRefusal(10, canvas)).toBeNull();
  expect(picturesRefusal(11, sample)).toBe(tooManyPictures(true));
  expect(picturesRefusal(11, answer)).toBe(tooManyPictures(false));
});

it('the list card draws each kind as its catalog row says', () => {
  expect(cardOf('brush')).toBe('sketch');
  expect(cardOf('affine:image')).toBe('sketch');
  expect(cardOf('affine:embed-capy-material')).toBe('titled');
  for (const kind of ['group', 'mindmap', 'affine:embed-capy-picture'])
    expect(cardOf(kind)).toBe('nothing');
  expect(() => cardOf('unicorn')).toThrow();
});

/** A block holding `runs`, a text with formula runs among them. */
const block = (runs: [string, Record<string, unknown>?][]) => {
  const map = new Y.Map<unknown>();
  new Y.Doc().getMap('blocks').set('b', map);
  const text = new Y.Text();
  map.set('prop:text', text);
  for (const [insert, attributes] of runs)
    text.insert(text.length, insert, attributes);
  return map;
};

it("Done's first finding is a character anywhere, before any formula, and each finding names its item", async () => {
  const items = [
    { formulas: ['\\frac{1}{'], id: 'note', values: [block([['Area']])] },
    { formulas: [], id: 'text', values: [block([['שלום']])] },
    { formulas: ['x^2', '\\sqrt{'], id: 'other', values: [block([['ok']])] },
  ];
  expect(await refusal(items)).toBe(
    m.drawing_board_character_refused({ char: 'ש' })
  );
  const all: Finding[] = [];
  for await (const finding of findings(items)) all.push(finding);
  expect(all).toEqual([
    { id: 'text', message: m.drawing_board_character_refused({ char: 'ש' }) },
    { id: 'note', message: m.drawing_board_formula_error() },
    { id: 'other', message: m.drawing_board_formula_error() },
  ]);
  expect(await refusal([items[0]])).toBe(m.drawing_board_formula_error());
  expect(
    await refusal([{ formulas: ['x^2'], id: 'ok', values: [block([['ok']])] }])
  ).toBeNull();
});

// KaTeX that fails to load fails Done, as before the module: the formula is
// not blamed (review nit 3).
it("a KaTeX chunk that fails to load fails Done's check", async () => {
  loadKatex.mockRejectedValueOnce(new Error('chunk'));
  await expect(
    refusal([{ formulas: ['x^2'], id: 'n', values: [block([['ok']])] }])
  ).rejects.toThrow('chunk');
});

// What `refused()` on the board checks: each element by its record, then each
// block with the blocks under it and their inline formulas.
it("a board's items are its elements, then its blocks with the blocks under them", () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap<unknown>('blocks');
  const add = (id: string, flavour: string, children: string[] = []) => {
    const map = new Y.Map<unknown>();
    blocks.set(id, map);
    map.set('sys:flavour', flavour);
    map.set('sys:children', Y.Array.from(children));
    return map;
  };
  const note = add('n', 'affine:note', ['p']);
  const paragraph = add('p', 'affine:paragraph');
  const text = new Y.Text();
  paragraph.set('prop:text', text);
  text.insert(0, 'Area ');
  text.insert(text.length, ' ', { latex: '\\frac{1}{2}bh' });
  const image = add('i', 'affine:image');
  const element = new Y.Map<unknown>();
  expect(
    boardItems(
      {
        blocks: [{ id: 'n' }, { id: 'i' }],
        elements: [{ id: 'e', yMap: element }],
      },
      blocks,
      inlineFormulas
    )
  ).toEqual([
    { formulas: [], id: 'e', values: [element] },
    { formulas: ['\\frac{1}{2}bh'], id: 'n', values: [note, paragraph] },
    { formulas: [], id: 'i', values: [image] },
  ]);
});

/** A source file under `src`. */
const read = (file: string) =>
  readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

/** The app's source files under `src`, tests and generated files left out. */
const sources = (
  dir = fileURLToPath(new URL('../..', import.meta.url))
): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return SOURCE.test(entry.name) && !TEST_OR_GENERATED.test(entry.name)
      ? [path]
      : [];
  });

// Done, the formula card's and the plane's Save and the list card go through
// this module: no other file says its refusals or reads the character table.
it("the module is the one place a server-drawn board's rules are said", () => {
  expect(
    sources().filter(
      (path) =>
        !path.endsWith('serverDrawn.ts') &&
        SAID.test(readFileSync(path, 'utf8'))
    )
  ).toEqual([]);
  for (const caller of [
    'features/blocksuite/boardFormula.ts',
    'features/blocksuite/boardPreview.ts',
    'features/blocksuite/drawingBoard.ts',
    'features/questions/GraphEditor.tsx',
    'features/questions/validation.ts',
    'features/quizzes/drawing/DrawingBoardScreen.tsx',
  ])
    expect(read(caller)).toMatch(IMPORTS_MODULE);
});

// The formula cards ask for characters on a board the server draws only, the
// screen saying which board that is (Epo 2026-12-11). MathLive and
// BlockSuite's editor don't run here, so their wiring is read.
it('the formula cards ask for characters only on a board the server draws', () => {
  expect(read('features/quizzes/drawing/DrawingBoardScreen.tsx')).toContain(
    'serverDrawn: isServerDrawn({ canvas, sample })'
  );
  expect(read('features/blocksuite/boardFormula.ts')).toContain(
    'characters: serverDrawnBoard(gfx.std)'
  );
  for (const opener of ['boardPlaneEditor.ts', 'boardShapeMarks.ts'])
    expect(read(`features/blocksuite/${opener}`)).toContain(
      'drawn: serverDrawnBoard(gfx.std)'
    );
  const graph = read('features/questions/GraphEditor.tsx');
  expect(graph).toContain('checked={!!plane?.drawn}');
  expect(graph).toContain('characters: checked');
});
