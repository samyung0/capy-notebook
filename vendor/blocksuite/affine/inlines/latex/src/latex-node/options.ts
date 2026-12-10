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
