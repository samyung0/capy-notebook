import type { FigureBlock } from '@/features/figures/figureMap';
import type { FlashcardContent } from '@/features/materials/blocks';

// The API exposes blocks as JSON. Go validates them with the note figure rules.
export function cardFigure(value: Record<string, unknown> | undefined) {
  if (
    value?.type === 'chart' ||
    value?.type === 'plot' ||
    value?.type === 'graph'
  )
    return value as FigureBlock;
}

export const isBlank = (card: FlashcardContent) =>
  !(
    card.front.trim() ||
    card.back.trim() ||
    card.image ||
    card.frontFigure ||
    card.backFigure
  );
