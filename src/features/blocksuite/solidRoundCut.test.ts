import { expect, it } from 'vitest';
import { roundHalf } from './solidRoundCut';

it('trims a cone at the same circle on both sides of the plane', () => {
  const cone = { h: 6, id: 'c', kind: 'cone', r: 3 } as const;
  expect(roundHalf(cone, 1 / 3, true, 'b')).toEqual({
    h: 2,
    id: 'b',
    kind: 'frustum',
    r: 3,
    t: 2,
  });
  expect(roundHalf(cone, 1 / 3, false, 'f')).toEqual({
    h: 4,
    id: 'f',
    kind: 'cone',
    r: 2,
  });
  expect(roundHalf(cone, 0.8, false, 'f')).toBeNull();
});

it('preserves cylinder radii and interpolates a widening frustum', () => {
  const cylinder = { h: 8, id: 'c', kind: 'cylinder', r: 2 } as const;
  expect(roundHalf(cylinder, 0.75, false, 'a')).toEqual({
    ...cylinder,
    h: 2,
    id: 'a',
  });
  const frustum = { ...cylinder, kind: 'frustum', t: 6 } as const;
  expect(roundHalf(frustum, 0.25, false, 'b')).toEqual({
    ...frustum,
    h: 6,
    id: 'b',
    r: 3,
  });
});
