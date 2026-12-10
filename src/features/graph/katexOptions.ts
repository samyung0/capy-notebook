/** How the board's KaTeX reads a formula: formula cards, plane and graph
 * formulas, and the parity corpus the collab renderer's katex-rs is held to
 * (katexParity.testing.ts). No imports, so a Node script reads it too. */

/** What MathLive writes that KaTeX has no command for. */
export const KATEX_OPTIONS = {
  macros: {
    '\\differentialD': '\\mathrm{d}',
    '\\exponentialE': '\\mathrm{e}',
    '\\imaginaryI': '\\mathrm{i}',
    '\\placeholder': '\\square',
  },
  // A formula asks for no more than this many ems, or expansions, whoever wrote it.
  maxExpand: 500,
  maxSize: 12,
  output: 'html',
  trust: false,
} as const;

/** The options for one formula. A formula KaTeX can't read is refused, never
 * drawn as its red error: a board holds only what both renderers draw (Epo
 * 2026-12-10, no fallbacks). Its own macros, or a \gdef in one formula would
 * change the others. */
export const formulaOptions = () => ({
  ...KATEX_OPTIONS,
  macros: { ...KATEX_OPTIONS.macros },
  throwOnError: true,
});
