import type { KatexOptions } from 'katex';

// Capy (local change 95): the host says how KaTeX reads an inline formula (the
// drawing board: its formula cards' options, a refusal for what they refuse).
// Upstream rendered with `{ displayMode: false }` alone.
let options = (): KatexOptions => ({ displayMode: false });

/** The options each inline formula renders with from now on, made for each
 * render (a `\gdef` in one formula changes no other). */
export function setLatexOptions(next: () => KatexOptions) {
  options = next;
}

export const latexOptions = () => options();

// Capy (local change 95): what the host does when a formula renders before its
// node is defined (the drawing board loads the node's code then, so a load that
// failed is tried again the next time a formula renders). Upstream defined the
// node with the package.
let loadNode = () => {};

/** Called each time a formula renders while `affine-latex-node` is undefined. */
export function setLatexNodeLoader(load: () => void) {
  loadNode = load;
}

export const loadLatexNode = () => loadNode();
