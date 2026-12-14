import { useCallback, useState } from 'react';

/** The card each note deck shows, by set, for the page's life. */
const shownCards = new Map<string, string>();

/**
 * The card a note's flashcard deck shows (`NoteCardDeck`). Its editor unmounts
 * while the embed is off screen and its room is let go; coming back shows the
 * same card, not the first (Epo 2026-12-14). Off (`enabled` false), nothing
 * is kept.
 */
export function useDeckCard(
  setId: string,
  enabled: boolean,
  first: string | undefined
) {
  const [shown, setShown] = useState(() =>
    enabled ? (shownCards.get(setId) ?? first) : undefined
  );
  const show = useCallback(
    (id: string | undefined) => {
      setShown(id);
      if (!enabled) return;
      if (id) shownCards.set(setId, id);
      else shownCards.delete(setId);
    },
    [enabled, setId]
  );
  return [shown, show] as const;
}
