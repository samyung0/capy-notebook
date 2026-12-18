import type { MaterialPreview } from '@/api/types';

/** The hosts the workspace canvas lends the page for its placed quizzes and sets
 * (Epo 2026-11-09): a placed card is the runner itself, rendered by the page into
 * the element its block adopts. Kept apart from the board's own code so the page
 * subscribes to it without loading BlockSuite. */

/** A placed quiz or set, or a film (Epo 2026-11-27): a film card plays its
 * file, view-only, with Open instead of Edit. */
export type CardMaterialKind = 'quiz' | 'flashcards' | 'film';
/** The kinds the Misc panel's New tile makes. */
export type StudyCardKind = Exclude<CardMaterialKind, 'film'>;

/** One placed card and the element the page renders its runner into. */
export type MaterialCardHost = {
  host: HTMLDivElement;
  kind: CardMaterialKind;
  materialId: string;
};

const cardHosts = new Map<string, MaterialCardHost>();
/** Just released: the element is kept for the rest of the tick, so a block BlockSuite
 * re-creates (a re-render of the view, a move between layers) adopts the same one and
 * the answer in progress inside it is never unmounted. */
const parkedHosts = new Map<string, MaterialCardHost>();
const watchers = new Set<(cards: Map<string, MaterialCardHost>) => void>();

const tellWatchers = () => {
  const cards = new Map(cardHosts);
  for (const watch of watchers) watch(cards);
};

/** The cards on the canvas now, and every change to that set: what the page
 * subscribes to for its portals. */
export const onMaterialHosts = (
  watch: (cards: Map<string, MaterialCardHost>) => void
) => {
  watchers.add(watch);
  watch(new Map(cardHosts));
  return () => {
    watchers.delete(watch);
  };
};

/** The host for this block: the element it had before, or a new one. */
export const adoptMaterialHost = (
  blockId: string,
  card: Omit<MaterialCardHost, 'host'>
) => {
  const kept = parkedHosts.get(blockId) ?? cardHosts.get(blockId);
  parkedHosts.delete(blockId);
  const host = kept?.host ?? document.createElement('div');
  host.className = 'capy-card-body';
  cardHosts.set(blockId, { ...card, host });
  tellWatchers();
  return host;
};

/** What a block holds for its card now, so a changed prop re-adopts. */
export const materialHostOf = (blockId: string) => cardHosts.get(blockId);

export const releaseMaterialHost = (blockId: string) => {
  const kept = cardHosts.get(blockId);
  if (!kept) return;
  cardHosts.delete(blockId);
  parkedHosts.set(blockId, kept);
  queueMicrotask(() => {
    if (parkedHosts.delete(blockId)) tellWatchers();
  });
};

/** Screen pixels at placement only. Existing blocks keep their saved bounds.
 * Older previews only recorded the first front's image. */
export function materialCardSize(
  kind: CardMaterialKind,
  preview?: MaterialPreview
): [number, number] {
  switch (kind) {
    case 'film':
      return [480, 308]; // Header above a 16:9 film.
    case 'quiz':
      return [440, 500];
    case 'flashcards': {
      const visual =
        preview?.kind === 'flashcards' &&
        (preview.hasVisual ?? preview.first?.hasImage);
      return [400, visual ? 500 : 340];
    }
  }
}

/** The cards whose material the person may edit, as the page reads it (Epo
 * 2026-11-13): the board's toolbar offers Edit from them. */
const editableCards = new Set<string>();
const stateWatchers = new Set<() => void>();
const tellState = () => {
  for (const watch of stateWatchers) watch();
};

export const onCardState = (watch: () => void) => {
  stateWatchers.add(watch);
  return () => {
    stateWatchers.delete(watch);
  };
};

export const cardEditable = (blockId: string) => editableCards.has(blockId);

export const setCardEditable = (blockId: string, editable: boolean) => {
  if (editableCards.has(blockId) === editable) return;
  if (editable) editableCards.add(blockId);
  else editableCards.delete(blockId);
  tellState();
};
