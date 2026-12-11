import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { katexResults, RESULTS, refusal } from './katexParity.testing';

const NESTED = 'KaTeX parse error: Maximum nesting depth (32) exceeded';
const braces = (n: number) => `${'{'.repeat(n)}x${'}'.repeat(n)}`;
const powers = (n: number) => `x${'^{x'.repeat(n)}${'}'.repeat(n)}`;

describe("KaTeX's nesting guard (katex-rs's 32 levels)", () => {
  it.each([
    // The formula itself is a level: 31 braces inside it make 32.
    ['31 braces', braces(31), null],
    ['32 braces', braces(32), NESTED],
    // A power's group is a level to parse and two to draw (supsub, ordgroup).
    ['15 powers', powers(15), null],
    ['16 powers', powers(16), NESTED],
    // Each combining accent stacks one more.
    ['31 accents', `a${'́'.repeat(31)}`, null],
    ['32 accents', `a${'́'.repeat(32)}`, NESTED],
  ])('%s', (_, tex, expected) => {
    expect(refusal(tex)).toBe(expected);
  });
});

describe('the parity corpus results', () => {
  it('are what KaTeX answers now (pnpm run gen:katex-parity rewrites them)', () => {
    expect(katexResults()).toEqual(JSON.parse(readFileSync(RESULTS, 'utf8')));
  });
});
