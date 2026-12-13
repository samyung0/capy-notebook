import { expect, it } from 'vitest';
import { parseCloneTarget } from './cloneLink';

it('reads an existing dashboard clone link and rejects anything else', () => {
  const token = 'mat_1a2b.AAAAAAAAAAAAAAAA';
  const href = '/?clone=note%3Amat_1a2b.AAAAAAAAAAAAAAAA';
  expect(
    parseCloneTarget(new URLSearchParams(href.slice(2)).get('clone'))
  ).toEqual({ id: 'mat_1a2b', kind: 'note', token });
  for (const bad of [
    `file:${token}`,
    'note:',
    'note:mat_1a2b',
    `note:${token}:b`,
    'note:../x',
    42,
  ])
    expect(parseCloneTarget(bad)).toBeNull();
});
