import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { RESULTS, resultsText, rowResults } from './rowParity.testing';

it('the row parity results are what the browser reads and draws now (pnpm run gen:row-parity rewrites them)', () => {
  expect(resultsText(rowResults())).toBe(readFileSync(RESULTS, 'utf8'));
});
