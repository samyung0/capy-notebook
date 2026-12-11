import type { ExploreKind, ExploreParams, ExploreSort } from '@/api/types';

/** The order with no pick from Explore's sort menu: Best match while
 * searching, Newest otherwise. */
export const defaultExploreSort = (q: string): ExploreSort =>
  q ? 'match' : 'newest';

/** Explore's list (Epo 2026-12-03, the Gallery mock): the tab's kind, the
 * query once typing settles, and the order picked or else the query's
 * default; Best match needs a query. */
export function exploreParams(
  kind: ExploreKind,
  q: string,
  pick?: ExploreSort
): ExploreParams & { sort: ExploreSort } {
  const sort = pick && (pick !== 'match' || q) ? pick : defaultExploreSort(q);
  return { kind, sort, ...(q ? { q } : {}) };
}

/** Whether `next` starts a search after `prev` or clears it: either drops
 * the picked order, so it is Best match while searching and Newest after. */
export const startsOrClears = (prev: string, next: string) =>
  !prev.trim() !== !next.trim();
