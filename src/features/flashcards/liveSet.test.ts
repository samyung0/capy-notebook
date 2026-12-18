import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { applyTextChange, mapOffset } from '@/features/collaboration/yText';
import { m } from '@/i18n';
import {
  addCard,
  addCardIssue,
  cardFace,
  liveCards,
  MAX_CARDS,
  readCards,
  seedCards,
  setCardVisual,
} from './liveSet';

function peers(): [Y.Doc, Y.Doc, () => void] {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const sync = () => {
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    Y.applyUpdate(a, Y.encodeStateAsUpdate(b));
  };
  return [a, b, sync];
}

it('converges when two writers add cards and type in the same face', () => {
  const [a, b, sync] = peers();
  seedCards(a, [{ back: 'b', front: 'Cell', id: 'c1' }]);
  sync();
  const fromA = addCard(a);
  const fromB = addCard(b);
  // Both appended after c1: same key, broken by id the same way everywhere.
  const faceA = cardFace(a, 'c1', 'front');
  const faceB = cardFace(b, 'c1', 'front');
  if (!(faceA && faceB)) throw new Error('missing face');
  applyTextChange(faceA, 'Cell wall');
  applyTextChange(faceB, 'The Cell');
  sync();
  expect(readCards(a)).toEqual(readCards(b));
  expect(readCards(a).map((card) => card.id)).toEqual([
    'c1',
    ...[fromA, fromB].sort(),
  ]);
  expect(readCards(a)[0]?.front).toBe('The Cell wall');
});

it('changes only what differs and keeps surrogate pairs whole', () => {
  const text = new Y.Doc().getText('t');
  text.insert(0, 'a😀b');
  const deltas: Y.YTextEvent['delta'][] = [];
  text.observe((event) => deltas.push(event.delta));
  applyTextChange(text, 'a😁b');
  expect(text.toString()).toBe('a😁b');
  expect(deltas[0]).toEqual([{ retain: 1 }, { delete: 2 }, { insert: '😁' }]);
});

it('carries a caret through a remote change', () => {
  expect(mapOffset(5, [{ retain: 2 }, { insert: 'xyz' }])).toBe(8);
  expect(mapOffset(5, [{ retain: 6 }, { insert: 'xyz' }])).toBe(5);
  expect(mapOffset(5, [{ retain: 1 }, { delete: 10 }])).toBe(1);
});

it('adds no card past the set cap, blank cards counted', () => {
  const doc = new Y.Doc();
  seedCards(
    doc,
    Array.from({ length: MAX_CARDS - 1 }, (_, i) => ({
      back: '',
      front: '',
      id: `c${i}`,
    }))
  );
  expect(addCardIssue(doc)).toBeNull();
  addCard(doc);
  expect(addCardIssue(doc)).toBe(m.flashcards_cards_max({ max: 500 }));
});

it('keeps one visual when a picture and a film race for a face', () => {
  const [a, b, sync] = peers();
  seedCards(a, [
    { back: '', front: 'Cell', id: 'c' },
    { back: '', front: 'text', id: 'other' },
  ]);
  sync();
  const store = liveCards(a);
  const other = store.snapshot()[1];
  setCardVisual(a, 'c', 'back', { assetId: 'picture' });
  setCardVisual(b, 'c', 'back', { fileId: 'film' });
  setCardVisual(b, 'c', 'front', { fileId: 'intro' });
  sync();
  const [card] = readCards(a);
  expect(readCards(b)).toEqual(readCards(a));
  expect(store.snapshot()).toEqual(readCards(a));
  // Only the card that changed is read again.
  expect(store.snapshot()[1]).toBe(other);
  expect(card).toMatchObject({ film: { fileId: 'intro' } });
  expect([card?.backImage, card?.backFilm].filter(Boolean)).toHaveLength(1);
  setCardVisual(a, 'c', 'back', null);
  sync();
  expect(readCards(b)[0]).toEqual({
    back: '',
    film: { fileId: 'intro' },
    front: 'Cell',
    id: 'c',
  });
});
