import type { CardFilm, CardImage } from '@/api/types';
import type { FlashcardContent } from '@/features/materials/blocks';

export type Face = 'front' | 'back';

/** A face's one visual: a picture or a film. */
export type CardVisual = CardImage | CardFilm;

type Visuals = Pick<
  FlashcardContent,
  'image' | 'film' | 'backImage' | 'backFilm'
>;

/** The visual a face shows under its text, if any. */
export const faceVisual = (
  card: Visuals,
  face: Face
): CardVisual | undefined =>
  face === 'front'
    ? (card.image ?? card.film)
    : (card.backImage ?? card.backFilm);

export const isFilm = (visual: CardVisual | undefined): visual is CardFilm =>
  !!visual && 'fileId' in visual;

/** A face's visual as the card's typed keys (`image` or `film` for the
 * front, `backImage` or `backFilm` for the back). */
export function visualKeys(face: Face, visual: CardVisual | undefined) {
  if (!visual) return {};
  if (isFilm(visual))
    return face === 'front'
      ? { film: { fileId: visual.fileId } }
      : { backFilm: { fileId: visual.fileId } };
  return face === 'front'
    ? { image: { assetId: visual.assetId } }
    : { backImage: { assetId: visual.assetId } };
}

/** A card's visuals alone, as fresh objects: for a node, a run or a read. */
export const visualsOf = (card: Visuals): Visuals => ({
  ...visualKeys('front', faceVisual(card, 'front')),
  ...visualKeys('back', faceVisual(card, 'back')),
});

/** Text or a visual on either face is enough to study (Sam 2026-12-17). */
export const isBlank = (card: FlashcardContent) =>
  !(
    card.front.trim() ||
    card.back.trim() ||
    card.image ||
    card.film ||
    card.backImage ||
    card.backFilm
  );
