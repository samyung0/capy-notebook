import {
  setLatexNodeLoader,
  setLatexOptions,
} from '@blocksuite/affine/inlines/latex';
import * as Y from 'yjs';
import { formulaOptions } from '@/features/graph/katexOptions';
import { loadKatex } from './boardFormulaDraw';

/* Inline formulas in a board's notes: AFFiNE's `affine-latex-node`, its editor
 * and KaTeX load once a board holds one or one is inserted (the text toolbar's
 * Inline equation, a paste, a peer's), never with the board: most boards have
 * none. They lay out with the formula cards' options, and one KaTeX refuses
 * shows BlockSuite's "Error equation" (local change 95). */

setLatexOptions(formulaOptions);

let defined: Promise<void> | null = null;

const logFailure = (error: unknown) => console.error(error);

/** Defines the node, its editor and their KaTeX, once. */
export const loadInlineFormulas = () => {
  defined ??= Promise.all([
    import('@blocksuite/affine/inlines/latex/view'),
    loadKatex(),
  ]).then(
    ([{ LatexViewExtension }]) => {
      // Its effect defines affine-latex-node and its editor's elements.
      if (!customElements.get('affine-latex-node'))
        new LatexViewExtension().effect();
    },
    (error) => {
      defined = null;
      throw error;
    }
  );
  return defined;
};

// A formula rendering before its node is defined loads it (local change 95):
// a load that failed is not remembered, so the next formula to render tries
// again.
setLatexNodeLoader(() => void loadInlineFormulas().catch(logFailure));

type Op = { attributes?: Record<string, unknown> };

/** The formulas of a text's runs. */
const formulasOf = (ops: Op[]) =>
  ops.flatMap(({ attributes }) =>
    typeof attributes?.latex === 'string' ? [attributes.latex] : []
  );

/** A block's text, or a text itself. */
const textOf = (value: unknown) =>
  value instanceof Y.Map
    ? value.get('prop:text')
    : value instanceof Y.Text
      ? value
      : null;

/** The inline formulas a block (or a text) holds. */
export const inlineFormulas = (value: unknown) => {
  const text = textOf(value);
  return text instanceof Y.Text ? formulasOf(text.toDelta() as Op[]) : [];
};

/** Whether a change brings a formula: a text's run formatted as one, or a
 * block (or a block's text) arriving with one. */
const brings = (event: Y.YEvent<Y.AbstractType<unknown>>) =>
  event instanceof Y.YTextEvent
    ? formulasOf(event.delta as Op[]).length > 0
    : event instanceof Y.YMapEvent &&
      [...event.keysChanged].some(
        (key) => inlineFormulas(event.target.get(key)).length > 0
      );

/** Loads the inline formula node when the board's `blocks` hold a formula: at
 * once, or when one is written. Answers how to stop watching. */
export function watchInlineFormulas(blocks: Y.Map<unknown>) {
  const load = () => loadInlineFormulas().catch(logFailure);
  if ([...blocks.values()].some((block) => inlineFormulas(block).length)) {
    void load();
    return () => undefined;
  }
  const watch = (events: Y.YEvent<Y.AbstractType<unknown>>[]) => {
    if (!events.some(brings)) return;
    blocks.unobserveDeep(watch);
    void load();
  };
  blocks.observeDeep(watch);
  return () => blocks.unobserveDeep(watch);
}

/** Every inline formula under `host` laid out before Done copies the notes:
 * none to wait for on a board whose notes hold none. Their code loads here if
 * the board's own load failed, and failing again fails Done, which the user
 * presses again: its picture never lacks a formula. */
export async function inlineFormulasDrawn(host: HTMLElement) {
  // A note's formula is its node, there before the node is defined.
  if (!host.querySelector('affine-latex-node')) return;
  await loadInlineFormulas();
  const nodes = [...host.querySelectorAll('affine-latex-node')];
  await Promise.all(nodes.map((node) => node.updateComplete));
  // KaTeX writes into each node once it has updated.
  await new Promise((resolve) => setTimeout(resolve));
  for (const node of nodes) node.getBoundingClientRect();
}

/** Whether html2canvas leaves `element` out of Done's copy of a note: an empty
 * inline formula, whose grey "Equation" placeholder shows on the canvas only
 * (Epo 2026-12-11). Its node takes no room in the copy, its gaps stay, as the
 * server lays it out (`picture` `kinds/note/inline.rs`). */
export const leftOutOfCopy = (element: Element) =>
  element.localName === 'affine-latex-node' &&
  (element as Partial<{ deltaLatex: string }>).deltaLatex === '';
