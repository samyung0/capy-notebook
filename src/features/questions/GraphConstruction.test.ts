import { expect, it } from 'vitest';
import { m } from '@/i18n';
import { constructionDraft } from './GraphConstruction';

it('gives each bad Divide ratio part its own field error', () => {
  const result = constructionDraft.safeParse({
    first: '1,5',
    kind: 'divide',
    second: '0',
  });
  expect(result.error?.issues).toEqual([
    expect.objectContaining({
      message: m.graph_construct_ratio_error(),
      path: ['first'],
    }),
    expect.objectContaining({
      message: m.graph_construct_ratio_error(),
      path: ['second'],
    }),
  ]);
  expect(
    constructionDraft.safeParse({ first: '2', kind: 'divide', second: '1.5' })
      .success
  ).toBe(true);
});
