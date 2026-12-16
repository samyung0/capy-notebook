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
  pictureAddRefusal,
  pictureBytesRefusal,
  picturesRefusal,
  refusal,
  rangeName,
  refusedIn,
  refusedValue,
  writtenCharacters,
} = await import('./serverDrawn');
const { PICTURES_MAX, tooManyPictures } = await import('./picturesMax');

const SOURCE = /\.tsx?$/;
const TEST_OR_GENERATED = /\.(test|generated)\.tsx?$/;
// The module's messages and the character table, said anywhere but in it
// (the picture count's in picturesMax.ts, which loads neither).
const SAID =
  /m\.drawing_(board_character_refused|board_formula_too_long|board_formula_error|pictures_too_many|sample_no_pictures)\b|boardCharacters\.generated/;
const IMPORTS_MODULE =
  /from '(\.\/|@\/features\/blocksuite\/)(serverDrawn|picturesMax)'/;
const RULES = /(serverDrawn|picturesMax)\.ts$/;
/** A key's name left in words: a letter, then a capital, `÷`, `×` or `.`. */
const KEY_LIKE = /[A-Za-z]+[A-Z÷×.]/;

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

it('a board holds at most 16 picture blocks, and a drawn sample none of its own', () => {
  const canvas = { canvas: true, sample: false };
  const answer = { canvas: false, sample: false };
  const sample = { canvas: false, sample: true };
  expect(PICTURES_MAX).toBe(16);
  expect(PICTURE_KINDS).toEqual(['affine:image']);
  // The count reads the rows' `counts`, as collab's does.
  expect(COUNTED_KINDS).toEqual(['affine:image']);
  expect(pictureAddRefusal(15, canvas)).toBeNull();
  expect(pictureAddRefusal(16, canvas)).toBe(tooManyPictures());
  expect(pictureAddRefusal(16, answer)).toBe(
    'A drawing can hold at most 16 pictures. Remove one to add another.'
  );
  expect(pictureAddRefusal(0, sample)).toBe(m.drawing_sample_no_pictures());
  expect(picturesRefusal(16)).toBeNull();
  expect(picturesRefusal(17)).toBe(tooManyPictures());
});

it('checks a pending drop or copy against the files already on the board', () => {
  const held = [{ file: new Blob([new Uint8Array(1 << 20)]) }, {}];
  expect(pictureBytesRefusal(held, 9 << 20)).toBeNull();
  expect(pictureBytesRefusal(held, (9 << 20) + 1)).toBe(
    m.drawing_pictures_too_large({ max: 10 })
  );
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
  add('n', 'affine:note', ['p']);
  const paragraph = add('p', 'affine:paragraph');
  const text = new Y.Text();
  paragraph.set('prop:text', text);
  text.insert(0, 'Area ');
  text.insert(text.length, ' ', { latex: '\\frac{1}{2}bh' });
  add('i', 'affine:image');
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
    { bound: null, formulas: [], id: 'e', latex: [], values: [[]] },
    {
      bound: null,
      formulas: ['\\frac{1}{2}bh'],
      id: 'n',
      values: [[], paragraph],
    },
    { bound: null, formulas: [], id: 'i', values: [[]] },
  ]);
});

// Review nit 7: a group's title and a canvas picture's caption are never
// drawn, so they are never refused; a note's picture draws its caption.
it('the character rule reads only the text the picture draws', async () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap<unknown>('blocks');
  const add = (id: string, props: Record<string, unknown>) => {
    const map = new Y.Map<unknown>();
    blocks.set(id, map);
    for (const [key, value] of Object.entries(props)) map.set(key, value);
    return map;
  };
  add('canvas-picture', {
    'prop:caption': 'שלום',
    'sys:flavour': 'affine:image',
  });
  add('note', {
    'sys:children': Y.Array.from(['note-picture']),
    'sys:flavour': 'affine:note',
  });
  const notePicture = add('note-picture', {
    'prop:caption': 'ok',
    'sys:flavour': 'affine:image',
  });
  const group = new Y.Map<unknown>();
  doc.getMap('elements').set('g', group);
  group.set('type', 'group');
  group.set('title', new Y.Text('سلام'));
  const text = new Y.Map<unknown>();
  doc.getMap('elements').set('t', text);
  text.set('type', 'text');
  text.set('text', new Y.Text('fine'));
  const items = () =>
    boardItems(
      {
        blocks: [{ id: 'canvas-picture' }, { id: 'note' }],
        elements: [
          { id: 'g', yMap: group },
          { id: 't', yMap: text },
        ],
      },
      blocks,
      inlineFormulas
    );
  expect(await refusal(items())).toBeNull();

  notePicture.set('prop:caption', 'ไทย');
  expect(await refusal(items())).toBe(
    m.drawing_board_character_refused({ char: 'ไ' })
  );
  notePicture.set('prop:caption', 'ok');
  (text.get('text') as Y.Text).insert(0, 'ש');
  expect(await refusal(items())).toBe(
    m.drawing_board_character_refused({ char: 'ש' })
  );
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
      (path) => !RULES.test(path) && SAID.test(readFileSync(path, 'utf8'))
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

// Epo 2026-12-12: Done keeps a board the server may draw to the numbers the
// editor makes and every other within the overflow guard, as collab's
// renderer does (`picture::bounds`), and its formulas to ones defining no
// command.
it("Done refuses numbers past the editor's or the guard and formulas defining commands", async () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap<unknown>('blocks');
  const element = (props: Record<string, unknown>) => {
    const map = new Y.Map<unknown>();
    doc.getMap('elements').set(String(props.id), map);
    for (const [key, value] of Object.entries(props)) map.set(key, value);
    return { id: String(props.id), yMap: map };
  };
  const shape = (extra: Record<string, unknown>) =>
    element({ id: 's', type: 'shape', xywh: '[0,0,100,100]', ...extra });
  const said = (own: { id: string; yMap: Y.Map<unknown> }) =>
    refusal(boardItems({ blocks: [], elements: [own] }, blocks, () => []));
  expect(await said(shape({ strokeWidth: 0.001 }))).toBe(
    m.drawing_board_number_refused({
      max: '12',
      min: '2',
      value: '0.001',
      what: m.drawing_board_range_line_width(),
    })
  );
  expect(await said(shape({ roughness: 3 }))).toBe(
    m.drawing_board_number_refused({
      max: '1.4',
      min: '0',
      value: '3',
      what: m.drawing_board_range_roughness(),
    })
  );
  expect(
    await said(
      element({
        axisMax: 1e9,
        axisStep: 1e-9,
        id: 'c',
        type: 'chart',
        xywh: '[0,0,10,10]',
      })
    )
  ).toBe(
    m.drawing_board_number_refused({
      max: '100',
      min: '0',
      value: '1000000000000000000',
      what: m.drawing_board_range_chart_lines(),
    })
  );
  expect(await said(shape({ radius: 1000, strokeWidth: 12 }))).toBeNull();

  // The guard, past which the renderer's maths panics (the review's polar
  // pan, plane ellipse and note border); a plane's pan and a note's scale
  // have no range.
  const guard = (value: string, what: string) =>
    m.drawing_board_number_refused({
      max: '1000000000000',
      min: '-1000000000000',
      value,
      what,
    });
  const plane = (extra: Record<string, unknown>) =>
    element({ id: 'p', type: 'plane', xywh: '[0,0,320,240]', ...extra });
  expect(await said(plane({ ppu: 20, ppuY: 80 }))).toBeNull();
  expect(await said(plane({ ppu: 20, ppuY: 1_000_001 }))).toBe(
    m.drawing_board_number_refused({
      max: '1000000',
      min: '0.000001',
      value: '1000001',
      what: m.drawing_board_range_graph_zoom(),
    })
  );
  expect(await said(plane({ polar: true, x0: 1e15 }))).toBe(
    guard('1000000000000000', m.drawing_board_range_position())
  );
  const rows = new Y.Map<unknown>();
  rows.set('e', {
    element: { center: [0, 0], id: 'e', radii: [1e15, 1e15], type: 'ellipse' },
    order: 'a0',
  });
  expect(await said(plane({ elements: rows }))).toBe(
    guard('1000000000000000', m.drawing_board_range_size())
  );
  expect(await said(plane({ x0: 1e9, y0: -1e9 }))).toBeNull();

  const note = new Y.Map<unknown>();
  blocks.set('n', note);
  note.set('sys:flavour', 'affine:note');
  note.set('prop:edgeless', { scale: 0.001, style: { borderSize: 4 } });
  note.set('prop:meta:createdAt', 1_763_800_000_000);
  note.set('sys:children', Y.Array.from<string>([]));
  const noteSaid = () =>
    refusal(
      boardItems({ blocks: [{ id: 'n' }], elements: [] }, blocks, () => [])
    );
  expect(await noteSaid()).toBeNull();
  note.set('prop:edgeless', { scale: 1, style: { borderSize: 1e15 } });
  expect(await noteSaid()).toBe(
    guard('1000000000000000', m.drawing_board_range_size())
  );

  const read = async () => undefined;
  expect(
    await formulaRefusal('\\def\\a{x}\\a', { characters: true, read })
  ).toBe(m.drawing_board_formula_defines({ command: '\\def' }));
  expect(
    await formulaRefusal('a \\\\def', { characters: true, read })
  ).toBeNull();
  expect(
    await formulaRefusal('\\def\\a{x}\\a', { characters: false, read })
  ).toBeNull();
});

// Epo 2026-12-12: the toast names a range in words, picked per range: a
// brush's lineWidth and a highlighter's read differently, and every range
// the catalog holds has its words; a number past the guard by its key's own
// name, a position or a size where no range's words fit.
it('the range toast names what it refuses in words', async () => {
  const doc = new Y.Doc();
  const stroke = (type: string, lineWidth: number) => {
    const map = new Y.Map<unknown>();
    doc.getMap('elements').set(type, map);
    map.set('type', type);
    map.set('lineWidth', lineWidth);
    return refusal(
      boardItems(
        { blocks: [], elements: [{ id: type, yMap: map }] },
        doc.getMap<unknown>('blocks'),
        () => []
      )
    );
  };
  expect(await stroke('brush', 40)).toBe(
    "Capy can't draw a pen width of 40: a canvas takes 2 to 12"
  );
  expect(await stroke('highlighter', 40)).toBe(
    "Capy can't draw a highlighter width of 40: a canvas takes 10 to 30"
  );
  const moved = new Y.Map<unknown>();
  doc.getMap('elements').set('far', moved);
  moved.set('type', 'shape');
  moved.set('xywh', '[1e15,0,10,10]');
  expect(
    await refusal(
      boardItems(
        { blocks: [], elements: [{ id: 'far', yMap: moved }] },
        doc.getMap<unknown>('blocks'),
        () => []
      )
    )
  ).toBe(
    "Capy can't draw a position of 1000000000000000: a canvas takes -1000000000000 to 1000000000000"
  );
  const { BOARD_CATALOG } = await import('@/api/board.generated');
  const names = BOARD_CATALOG.ranges.map((range) => rangeName(range));
  expect(names).not.toContain(undefined);
  expect(names.filter((name) => KEY_LIKE.test(name))).toEqual([]);
});

// The renderer refuses the characters a formula's layout writes, those
// written as codes among them (the crate recheck): Done reads them too, on
// the one table, in a formula card, an element's LaTeX and a note's formula.
it('a character written as a code is refused as one written out', async () => {
  const alef = m.drawing_board_character_refused({ char: 'א' });
  const check = (latex: string, characters = true) =>
    formulaRefusal(latex, { characters, read: katexReads });
  for (const latex of [
    '\\char"05D0',
    '\\char1488',
    "\\char'2720",
    '\\@char{1488}',
    'x^{\\text{\\char"5D0}}',
  ])
    expect(await check(latex)).toBe(alef);
  expect(await check('\\char"41 \\char`\\a \\char"1F600')).toBeNull();
  expect(await check('\\char"05D0', false)).toBeNull();

  const doc = new Y.Doc();
  const card = new Y.Map<unknown>();
  doc.getMap('elements').set('f', card);
  card.set('type', 'formula');
  card.set('latex', '\\frac{1}{\\char"05D0}');
  const items = boardItems(
    { blocks: [], elements: [{ id: 'f', yMap: card }] },
    doc.getMap('blocks'),
    inlineFormulas
  );
  expect(items[0].latex).toEqual(['\\frac{1}{\\char"05D0}']);
  expect(await refusal(items)).toBe(alef);
  expect(
    await refusal([{ formulas: ['x+\\char1488'], id: 'n', values: [] }])
  ).toBe(alef);
});

// Only a code writes a character the source doesn't hold: no KaTeX command
// writes one the table lacks where the picture lays it out (its MathML side
// aside), so the check reads codes alone.
it("no KaTeX command writes a character a canvas can't hold", async () => {
  const katex = (await import('katex')).default;
  const source = (path: string) =>
    readFileSync(
      new URL(`../../../node_modules/katex/src/${path}`, import.meta.url),
      'utf8'
    );
  const text = [
    'macros.ts',
    'symbols.ts',
    ...readdirSync(
      new URL('../../../node_modules/katex/src/functions/', import.meta.url)
    )
      .filter((file) => file.endsWith('.ts'))
      .map((file) => `functions/${file}`),
  ]
    .map(source)
    .join('');
  const names = new Set(
    [...text.matchAll(/"(\\\\[A-Za-z@]+)"/g)].map(([, name]) =>
      name.replaceAll('\\\\', '\\')
    )
  );
  expect(names.size).toBeGreaterThan(900);
  // `\\show` logs what it reads.
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const refused: string[] = [];
  for (const name of names)
    for (const latex of [`${name}{x}{y}{z}`, `\\text{${name}{x}{y}{z}}`]) {
      let written = '';
      try {
        written = writtenCharacters(katex, latex);
      } catch {
        continue;
      }
      if (refusedIn(written)) refused.push(latex);
    }
  log.mockRestore();
  expect(refused).toEqual([]);
});

it('counts nested note blocks from the first child, as the picture reader does', async () => {
  const doc = new Y.Doc();
  const blocks = doc.getMap<unknown>('blocks');
  let parent: Y.Map<unknown> | undefined;
  for (let depth = 0; depth <= 65; depth++) {
    const block = new Y.Map<unknown>();
    blocks.set(String(depth), block);
    block.set('sys:flavour', depth ? 'affine:list' : 'affine:note');
    parent?.set('sys:children', Y.Array.from([String(depth)]));
    parent = block;
    if (depth < 64) continue;
    const items = boardItems(
      { blocks: [{ id: '0' }], elements: [] },
      blocks,
      () => []
    );
    expect(await refusal(items)).toBe(
      depth === 64 ? null : m.drawing_board_note_depth({ max: 64 })
    );
  }
  doc.destroy();
});
