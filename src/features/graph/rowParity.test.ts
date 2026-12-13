import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { RESULTS, type RowCase, rowResults } from './rowParity.testing';

it('the row parity results are what the browser reads and draws now (pnpm run gen:row-parity rewrites them)', () => {
  const expected: RowCase[] = readFileSync(RESULTS, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  const rows = rowResults();
  expect(rows).toHaveLength(expected.length);
  for (const [i, row] of rows.entries()) {
    const fixture = expected[i];
    expect(row.latex).toBe(fixture.latex);
    expect(row.read, row.latex).toEqual(fixture.read);
    expect(row.draws, row.latex).toHaveLength(fixture.draws.length);
    for (const [j, { runs, ...look }] of row.draws.entries()) {
      const { runs: points, ...view } = fixture.draws[j];
      expect(look, row.latex).toEqual(view);
      expect(runs, row.latex).toHaveLength(points.length);
      for (const [k, run] of runs.entries()) {
        expect(run, row.latex).toHaveLength(points[k].length);
        // V8 versions differ in the last bits of powers and roots. Only
        // sampled coordinates may drift, including very large offscreen ones.
        for (const [index, value] of run.entries()) {
          const target = points[k][index];
          if (value !== target) {
            expect(Math.abs(value - target), row.latex).toBeLessThanOrEqual(
              1e-12 * Math.max(1, Math.abs(target))
            );
          }
        }
      }
    }
  }
});
