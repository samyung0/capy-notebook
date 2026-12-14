import { expect, it } from 'vitest';
import { edgeFraction } from './solidDivision';

it('uses the actual edge length for exam constructions', () => {
  expect(edgeFraction('ratio', 8, 5, 3)).toBe(0.625);
  expect(edgeFraction('percent', 8, 62.5, 0)).toBe(0.625);
  expect(edgeFraction('distance', 14, 9, 0)).toBe(9 / 14);
});

it('keeps the new point strictly inside the edge', () => {
  expect(edgeFraction('ratio', 8, 5, 0)).toBeNull();
  expect(edgeFraction('ratio', 8, 0, 5)).toBeNull();
  expect(edgeFraction('distance', 14, 14, 0)).toBeNull();
  expect(edgeFraction('percent', 8, 100, 0)).toBeNull();
  expect(edgeFraction('distance', 8, Number.NaN, 0)).toBeNull();
});
