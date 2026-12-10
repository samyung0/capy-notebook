import { beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { getLocale, m } from '@/i18n';
import { LATEX_MAX } from './boardData';

/* Inline formulas' node and KaTeX load only once a board holds a formula. */

getLocale();
const spies = vi.hoisted(() => ({
  defined: new Set<string>(),
  effect: vi.fn(),
  katex: vi.fn(),
  view: vi.fn(),
}));

vi.mock('@blocksuite/affine/inlines/latex', () => ({
  setLatexOptions: vi.fn(),
}));
vi.mock('@blocksuite/affine/inlines/latex/view', () => {
  spies.view();
  return {
    LatexViewExtension: class {
      effect() {
        spies.effect();
        spies.defined.add('affine-latex-node');
      }
    },
  };
});
vi.mock('./boardFormulaDraw', () => ({
  loadKatex: async () => {
    spies.katex();
    return (await import('katex')).default;
  },
}));

Object.assign(globalThis, {
  customElements: {
    get: (name: string) => (spies.defined.has(name) ? class {} : undefined),
  },
});

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  spies.defined.clear();
});

const board = () => new Y.Doc().getMap<unknown>('blocks');

type Run = [string, Record<string, unknown>?];

/** Adds a paragraph block holding `runs`; answers its text. */
const add = (blocks: Y.Map<unknown>, id: string, runs: Run[]) => {
  const block = new Y.Map<unknown>();
  const text = new Y.Text();
  block.set('sys:flavour', 'affine:paragraph');
  block.set('prop:text', text);
  blocks.set(id, block);
  for (const [insert, attributes] of runs)
    text.insert(text.length, insert, attributes);
  return text;
};

it('a board without formulas never loads the node or KaTeX', async () => {
  const { watchInlineFormulas } = await import('./boardLatex');
  const blocks = board();
  const text = add(blocks, 'p', [['Area of a triangle']]);
  watchInlineFormulas(blocks);
  text.insert(0, 'The ');
  text.format(0, 3, { bold: true });
  add(blocks, 'q', [['More text']]);
  await new Promise((resolve) => setTimeout(resolve));
  expect(spies.view).not.toHaveBeenCalled();
  expect(spies.katex).not.toHaveBeenCalled();
});

it('a formula typed or sent by a peer defines the node once', async () => {
  const { watchInlineFormulas } = await import('./boardLatex');
  const blocks = board();
  const text = add(blocks, 'p', [['Area ']]);
  watchInlineFormulas(blocks);
  text.insert(text.length, ' ', { latex: '' });
  await vi.waitFor(() => expect(spies.effect).toHaveBeenCalledOnce());
  expect(spies.katex).toHaveBeenCalledOnce();
  add(blocks, 'q', [[' ', { latex: 'x^2' }]]);
  await new Promise((resolve) => setTimeout(resolve));
  expect(spies.effect).toHaveBeenCalledOnce();
});

it("a peer's block arriving with a formula loads it", async () => {
  const { watchInlineFormulas } = await import('./boardLatex');
  const blocks = board();
  watchInlineFormulas(blocks);
  const peer = new Y.Doc();
  add(peer.getMap('blocks'), 'p', [['Area '], [' ', { latex: 'x^2' }]]);
  Y.applyUpdate(blocks.doc as Y.Doc, Y.encodeStateAsUpdate(peer));
  await vi.waitFor(() => expect(spies.effect).toHaveBeenCalledOnce());
});

it('a board opened holding a formula loads it at once', async () => {
  const { watchInlineFormulas } = await import('./boardLatex');
  const blocks = board();
  add(blocks, 'p', [['Area '], [' ', { latex: '\\frac{1}{2}bh' }]]);
  watchInlineFormulas(blocks);
  await vi.waitFor(() => expect(spies.effect).toHaveBeenCalledOnce());
});

it("Done refuses an inline formula as it refuses a formula card's", async () => {
  const { formulaRefusal, inlineFormulas } = await import('./boardLatex');
  const blocks = board();
  add(blocks, 'p', [['Area '], [' ', { latex: 'x^2' }], [' and more']]);
  expect(inlineFormulas(blocks.get('p'))).toEqual(['x^2']);
  expect(await formulaRefusal('\\frac{1}{2}bh')).toBeNull();
  // An empty one draws nothing and passes (Epo 2026-12-11).
  expect(await formulaRefusal('')).toBeNull();
  expect(await formulaRefusal('\\frac{1}{')).toBe(
    m.drawing_board_formula_error()
  );
  expect(await formulaRefusal('x'.repeat(LATEX_MAX + 1))).toBe(
    m.drawing_board_formula_too_long()
  );
  expect(await formulaRefusal('\\text{שלום}')).toBe(
    m.drawing_board_character_refused({ char: 'ש' })
  );
});

it("an empty inline formula is left out of Done's copy of its note", async () => {
  const { leftOutOfCopy } = await import('./boardLatex');
  const node = (deltaLatex: string) =>
    ({ deltaLatex, localName: 'affine-latex-node' }) as never;
  expect(leftOutOfCopy(node(''))).toBe(true);
  expect(leftOutOfCopy(node('x^2'))).toBe(false);
  expect(leftOutOfCopy({ deltaLatex: '', localName: 'span' } as never)).toBe(
    false
  );
});
