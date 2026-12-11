import { createContext, useContext, useEffect, useRef } from 'react';
import type { DeletedItem } from '@/api/client';
import {
  type DeletedTarget,
  useShowsDeleted,
} from '@/features/collaboration/lostEdits';

/** A deleted item whose unsent edits the body shows (Q39): the header's ⋮
 * and the deleted strip download what shows (Epo 2026-11-20). */
export interface ShownDeleted {
  item: DeletedItem;
  target: DeletedTarget;
}

export const ShownDeletedContext = createContext<
  ((shown: ShownDeleted | null) => void) | null
>(null);

/** Names the deleted item the body shows its unsent edits of, once its room,
 * session or note drawing shows them (`useShowsDeleted`): before, a Download
 * would draw nothing. */
export function useShowDeleted(
  target: DeletedTarget | null,
  item: DeletedItem | undefined
) {
  const set = useContext(ShownDeletedContext);
  const drawn = useShowsDeleted(target);
  const shown = drawn && target && item ? { item, target } : null;
  const latest = useRef(shown);
  latest.current = shown;
  const key = shown
    ? [target?.id, ...(target?.keys ?? []), item?.kind, item?.name].join('\n')
    : '';
  useEffect(() => {
    if (!(set && key)) return;
    set(latest.current);
    return () => set(null);
  }, [set, key]);
}
