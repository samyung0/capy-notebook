/** The KaTeX side of the formula parity test (todo-canvas-picture-renderer.md
 * §5a): the board's KaTeX (patched with katex-rs's nesting guard) over the
 * corpus in the picture crate's fixtures, each formula accepted (null) or
 * refused with its error's message. results.json there holds the answers;
 * the crate's Rust test holds katex-rs to them, katexParity.test.ts holds them
 * to KaTeX, and `pnpm run gen:katex-parity` writes them again. */
import { readFileSync } from 'node:fs';
import katex from 'katex';
import { formulaOptions } from './katexOptions';

const FIXTURES = new URL(
  '../../../collaboration-rs/crates/picture/fixtures/katex/',
  import.meta.url
);
export const RESULTS = new URL('results.json', FIXTURES);

/** Every array lines up with its file: hostile.json (3,011 generated and
 * mutated inputs) and formulas.json (62 real formulas). */
export type KatexResults = {
  formulas: (string | null)[];
  hostile: (string | null)[];
  katex: string;
};

/** Null when the board's KaTeX draws `tex`, else why it refuses it. */
export function refusal(tex: string) {
  try {
    katex.renderToString(tex, formulaOptions());
    return null;
  } catch (error) {
    if (error instanceof katex.ParseError) return error.message;
    // A few garbage inputs trip KaTeX's own assertions; refused all the same.
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    throw error;
  }
}

const corpus = (name: string): { tex: string }[] =>
  JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'));

export function katexResults(): KatexResults {
  // KaTeX warns on each input LaTeX itself would reject (strict: 'warn').
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    return {
      formulas: corpus('formulas.json').map(({ tex }) => refusal(tex)),
      hostile: corpus('hostile.json').map(({ tex }) => refusal(tex)),
      katex: katex.version,
    };
  } finally {
    console.warn = warn;
  }
}
