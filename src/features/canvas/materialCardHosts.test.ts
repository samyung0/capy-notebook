import { parseHTML } from 'linkedom';
import { expect, it } from 'vitest';
import {
  adoptMaterialHost,
  cardEditable,
  materialCardSize,
  onCardState,
  onMaterialHosts,
  releaseMaterialHost,
  setCardEditable,
} from './materialCardHosts';

// The registry makes its hosts with `document`; the tests run without a DOM.
const { document } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, { document });

// The page renders a placed card's runner into the host the block lends it, so the
// set of hosts is what it subscribes to (Epo 2026-11-09).
it('lends a host per card and takes it back when the card goes', async () => {
  const seen: Map<string, { materialId: string }>[] = [];
  const stop = onMaterialHosts((cards) => seen.push(cards));
  expect(seen.at(-1)?.size).toBe(0);

  const host = adoptMaterialHost('block-1', {
    kind: 'quiz',
    materialId: 'qz_1',
  });
  expect(seen.at(-1)?.get('block-1')?.materialId).toBe('qz_1');

  releaseMaterialHost('block-1');
  await Promise.resolve();
  expect(seen.at(-1)?.has('block-1')).toBe(false);
  stop();
  expect(host.className).toBe('capy-card-body');
});

// BlockSuite re-creates a block's view; the same element must come back, so an
// answer in progress inside it is never unmounted.
it('gives a re-created block the same host for its card', async () => {
  const first = adoptMaterialHost('block-2', {
    kind: 'flashcards',
    materialId: 'set_1',
  });
  releaseMaterialHost('block-2');
  const again = adoptMaterialHost('block-2', {
    kind: 'flashcards',
    materialId: 'set_1',
  });
  expect(again).toBe(first);
  // The release of the view it left does not take the card away.
  await Promise.resolve();
  const live: Map<string, unknown>[] = [];
  const stop = onMaterialHosts((cards) => live.push(cards));
  expect(live.at(-1)?.has('block-2')).toBe(true);
  stop();
});

// The card points at another material (an undo, a paste repointed): the page's host
// follows it.
it('follows a card repointed at another material', () => {
  const seen: Map<string, { kind: string; materialId: string }>[] = [];
  const stop = onMaterialHosts((cards) => seen.push(cards));
  const host = adoptMaterialHost('block-3', {
    kind: 'quiz',
    materialId: 'qz_2',
  });
  expect(
    adoptMaterialHost('block-3', { kind: 'quiz', materialId: 'qz_3' })
  ).toBe(host);
  expect(seen.at(-1)?.get('block-3')?.materialId).toBe('qz_3');
  stop();
});

// The board's toolbar offers Edit for a card the page says may be edited
// (Epo 2026-11-13), and each change reaches its watcher.
it('tells the board which cards may be edited', () => {
  let told = 0;
  const stop = onCardState(() => {
    told += 1;
  });
  setCardEditable('block-4', true);
  expect(cardEditable('block-4')).toBe(true);
  setCardEditable('block-4', false);
  expect(cardEditable('block-4')).toBe(false);
  expect(told).toBe(2);
  stop();
});

it('reserves extra height for visual sets, including older previews with a picture', () => {
  const set = { cardCount: 2, kind: 'flashcards' } as const;
  expect(materialCardSize('flashcards', set)).toEqual([400, 340]);
  expect(materialCardSize('flashcards', { ...set, hasVisual: true })).toEqual([
    400, 500,
  ]);
  expect(
    materialCardSize('flashcards', {
      ...set,
      first: { front: '', hasImage: true },
    })
  ).toEqual([400, 500]);
});
