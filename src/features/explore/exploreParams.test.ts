import { expect, it } from 'vitest';
import { exploreParams, startsOrClears } from './exploreParams';

it('lists Newest first, and Best match while searching', () => {
  expect(exploreParams('all', '')).toEqual({ kind: 'all', sort: 'newest' });
  expect(exploreParams('bank', 'osmosis')).toEqual({
    kind: 'bank',
    q: 'osmosis',
    sort: 'match',
  });
  // A pick holds; Best match needs a query.
  expect(exploreParams('quiz', 'cells', 'name').sort).toBe('name');
  expect(exploreParams('quiz', '', 'match').sort).toBe('newest');
});

it('drops the pick when a search starts or clears', () => {
  expect(startsOrClears('', 'o')).toBe(true);
  expect(startsOrClears('osmo', '  ')).toBe(true);
  expect(startsOrClears('osmo', 'osmosis')).toBe(false);
  expect(startsOrClears('', ' ')).toBe(false);
});
