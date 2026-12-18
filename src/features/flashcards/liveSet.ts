import { useSyncExternalStore } from 'react';
import * as Y from 'yjs';
import { EMBED_CATALOG } from '@/api/embeds.generated';
import { passesCap } from '@/api/mergedCap';
import { LOCAL_EDIT } from '@/features/collaboration/yText';
import type { FlashcardContent } from '@/features/materials/blocks';
import { m } from '@/i18n';
import { uid } from '@/lib/id';
import { keyBetween } from '@/lib/orderKey';
import { type CardVisual, type Face, faceVisual, visualKeys } from './content';

/* A flashcard set's live document (live-items DESIGN.md 1.4): the root map
 * `cards`, card id -> {order, front: Y.Text, back: Y.Text, image?, backImage?}.
 * `image` (the front's) and `backImage` (the back's) each hold one plain
 * visual, `{assetId}` (a picture) or `{fileId}` (a film): one slot per face,
 * so two editors adding different visuals to a face keep the last, never
 * both. The collaboration server checks every update against this shape
 * (collaboration-rs/crates/items/src/flashcards.rs) and projects it to the
 * set's Plate content (`image`/`film`, `backImage`/`backFilm`), so reads
 * elsewhere keep their JSON. */

export const CARDS_ROOT = 'cards';
/** The server's caps (characters; maxLength counts UTF-16 units, stricter). */
export const MAX_FRONT = EMBED_CATALOG.limits.CARD_FRONT_MAX;
export const MAX_BACK = EMBED_CATALOG.limits.CARD_BACK_MAX;
/** The most cards a set holds (Epo 2026-12-11), blank ones counted as the
 * server counts them. */
export const MAX_CARDS = EMBED_CATALOG.limits.CARD_COUNT_MAX;

export const setScope = (doc: Y.Doc) => doc.getMap<Y.Map<unknown>>(CARDS_ROOT);

interface Entry {
  card: Y.Map<unknown>;
  id: string;
  order: string;
}

function entries(doc: Y.Doc): Entry[] {
  const out: Entry[] = [];
  setScope(doc).forEach((card, id) => {
    if (!(card instanceof Y.Map)) return;
    const order = card.get('order');
    out.push({ card, id, order: typeof order === 'string' ? order : '' });
  });
  // Two writers who inserted at the same place hold the same key; the id
  // breaks the tie the same way everywhere (the server sorts alike).
  return out.sort((a, b) =>
    a.order < b.order
      ? -1
      : a.order > b.order
        ? 1
        : a.id < b.id
          ? -1
          : a.id > b.id
            ? 1
            : 0
  );
}

const SLOT: Record<Face, string> = { back: 'backImage', front: 'image' };

function slot(card: Y.Map<unknown>, face: Face): CardVisual | undefined {
  const value = card.get(SLOT[face]) as
    | { assetId?: unknown; fileId?: unknown }
    | null
    | undefined;
  if (typeof value?.assetId === 'string') return { assetId: value.assetId };
  if (typeof value?.fileId === 'string') return { fileId: value.fileId };
}

const textOf = (card: Y.Map<unknown>, field: 'front' | 'back') => {
  const text = card.get(field);
  return text instanceof Y.Text ? text.toString() : '';
};

/** Every card, in order, as plain content. */
export function readCards(doc: Y.Doc): FlashcardContent[] {
  return entries(doc).map(({ card, id }) => readCard(card, id));
}
function readCard(card: Y.Map<unknown>, id: string): FlashcardContent {
  return {
    back: textOf(card, 'back'),
    front: textOf(card, 'front'),
    id,
    ...visualKeys('front', slot(card, 'front')),
    ...visualKeys('back', slot(card, 'back')),
  };
}

/** A card's face to bind a field to. */
export function cardFace(
  doc: Y.Doc,
  id: string,
  field: 'front' | 'back'
): Y.Text | null {
  const card = setScope(doc).get(id);
  const text = card instanceof Y.Map ? card.get(field) : null;
  return text instanceof Y.Text ? text : null;
}

function cardMap(order: string, front = '', back = '') {
  const card = new Y.Map<unknown>();
  card.set('order', order);
  card.set('front', new Y.Text(front));
  card.set('back', new Y.Text(back));
  return card;
}

/** Why a card cannot be added to the set as it reads now: one past
 * MAX_CARDS does not go (its message), as two editors' adds merged at once
 * may leave the set past it (`passesCap`). Null when it can. */
export function addCardIssue(doc: Y.Doc): string | null {
  const held = setScope(doc).size;
  return passesCap(held + 1, held, MAX_CARDS)
    ? m.flashcards_cards_max({ max: MAX_CARDS })
    : null;
}

/** Appends a blank card; returns its id. */
export function addCard(doc: Y.Doc): string {
  const id = uid('card');
  const last = entries(doc).at(-1)?.order ?? null;
  doc.transact(() => {
    setScope(doc).set(id, cardMap(keyBetween(last, null)));
  }, LOCAL_EDIT);
  return id;
}

export function removeCard(doc: Y.Doc, id: string) {
  doc.transact(() => setScope(doc).delete(id), LOCAL_EDIT);
}

const plainVisual = (visual: CardVisual) =>
  'fileId' in visual ? { fileId: visual.fileId } : { assetId: visual.assetId };

/** Puts a picture or a film on a face, replacing what it held; null
 * removes it. */
export function setCardVisual(
  doc: Y.Doc,
  id: string,
  face: Face,
  visual: CardVisual | null
) {
  const card = setScope(doc).get(id);
  if (!(card instanceof Y.Map)) return;
  doc.transact(() => {
    if (visual) card.set(SLOT[face], plainVisual(visual));
    else card.delete(SLOT[face]);
  }, LOCAL_EDIT);
}

/** Seeds a set from its stored cards, as the server bootstraps a room (the
 * MSW stand-in and tests use it). */
export function seedCards(doc: Y.Doc, cards: FlashcardContent[]) {
  let order: string | null = null;
  doc.transact(() => {
    for (const card of cards) {
      order = keyBetween(order, null);
      const map = cardMap(order, card.front, card.back);
      for (const face of ['front', 'back'] as const) {
        const visual = faceVisual(card, face);
        if (visual) map.set(SLOT[face], plainVisual(visual));
      }
      setScope(doc).set(card.id, map);
    }
  });
}

// The room, grid and dialog share a snapshot. Only changes to order or
// membership need a sort; a card's own edits reread just that card.
function cardStore(doc: Y.Doc) {
  const root = setScope(doc);
  let cards = readCards(doc);
  const listeners = new Set<() => void>();
  root.observeDeep((events) => {
    const changed = new Set<string>();
    for (const event of events) {
      const [id] = event.path;
      if (
        typeof id !== 'string' ||
        (event.path.length === 1 && event.keys.has('order'))
      ) {
        cards = readCards(doc);
        for (const notify of listeners) notify();
        return;
      }
      changed.add(id);
    }
    cards = cards.map((card) => {
      const map = changed.has(card.id) && root.get(card.id);
      return map ? readCard(map, card.id) : card;
    });
    for (const notify of listeners) notify();
  });
  return {
    snapshot: () => cards,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
  };
}

const stores = new WeakMap<Y.Doc, ReturnType<typeof cardStore>>();
export function liveCards(doc: Y.Doc) {
  let store = stores.get(doc);
  if (!store) {
    store = cardStore(doc);
    stores.set(doc, store);
  }
  return store;
}

const EMPTY: FlashcardContent[] = [];
const emptyStore = { snapshot: () => EMPTY, subscribe: () => () => undefined };

export function useCards(doc: Y.Doc | null | undefined): FlashcardContent[] {
  const { subscribe, snapshot } = doc ? liveCards(doc) : emptyStore;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
