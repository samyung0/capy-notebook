import { beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

/* Inline formulas' node and KaTeX load only once a board holds a formula. */

const spies = vi.hoisted(() => ({
  defined: new Set<string>(),
  effect: vi.fn(),
  /** How many KaTeX loads fail next. */
  failing: 0,
  katex: vi.fn(),
  /** What a formula rendering before its node is defined runs. */
  rendering: vi.fn((_load: () => void) => undefined),
  view: vi.fn(),
}));

vi.mock('@blocksuite/affine/inlines/latex', () => ({
  setLatexNodeLoader: spies.rendering,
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
    if (spies.failing > 0) {
      spies.failing--;
      throw new Error('chunk');
    }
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

it("a block's inline formulas are its text's formula runs", async () => {
  const { inlineFormulas } = await import('./boardLatex');
  const blocks = board();
  add(blocks, 'p', [['Area '], [' ', { latex: 'x^2' }], [' and more']]);
  expect(inlineFormulas(blocks.get('p'))).toEqual(['x^2']);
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

// Review nit 10: a board whose formula code failed to load shows none, so Done
// loads it before its picture, and fails while it can't.
it("Done loads the formula code a failed load left out, and fails while it can't", async () => {
  const { inlineFormulasDrawn, watchInlineFormulas } = await import(
    './boardLatex'
  );
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  spies.failing = 2;
  const blocks = board();
  add(blocks, 'p', [['Area '], [' ', { latex: 'x^2' }]]);
  watchInlineFormulas(blocks);
  await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(spies.effect).not.toHaveBeenCalled();

  const node = {
    getBoundingClientRect: vi.fn(),
    updateComplete: Promise.resolve(true),
  };
  const notes = (held: object | null) =>
    ({
      querySelector: () => held,
      querySelectorAll: () => (held ? [held] : []),
    }) as unknown as HTMLElement;
  await expect(inlineFormulasDrawn(notes(node))).rejects.toThrow('chunk');
  await inlineFormulasDrawn(notes(node));
  expect(spies.effect).toHaveBeenCalledOnce();
  expect(node.getBoundingClientRect).toHaveBeenCalledOnce();
  // Notes holding none wait for nothing.
  spies.katex.mockClear();
  await inlineFormulasDrawn(notes(null));
  expect(spies.katex).not.toHaveBeenCalled();
  error.mockRestore();
});

// Recheck of nit 10: a failed load isn't remembered, so the board shows its
// formulas once one renders again, with no timer.
it('a formula rendering after a failed load loads the node again', async () => {
  await import('./boardLatex');
  const render = spies.rendering.mock.lastCall?.[0];
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  spies.failing = 1;
  render?.();
  await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(spies.effect).not.toHaveBeenCalled();
  render?.();
  await vi.waitFor(() => expect(spies.effect).toHaveBeenCalledOnce());
  expect(spies.katex).toHaveBeenCalledTimes(2);
  error.mockRestore();
});
