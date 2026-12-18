import { createContext, useContext, useEffect, useState } from 'react';
import type { AnonymousFilm } from '@/api/types';

/** A signed-out page's read of a film it shows, through the page's own link:
 * a shared note's (its film blocks and its sets' cards) or a shared set's.
 * Read on demand: short-lived film links stay out of the cached page HTML. */
export type PublicFilmRead = (
  fileId: string,
  signal: AbortSignal
) => Promise<AnonymousFilm>;

/** Set on shared pages; the app reads films with the reader's own access. */
export const PublicFilmContext = createContext<PublicFilmRead | null>(null);

/** The film as the page's link reads it: undefined while read, null when the
 * page may not show it. */
export function usePublicFilm(
  fileId: string
): AnonymousFilm | null | undefined {
  const read = useContext(PublicFilmContext);
  const [link, setLink] = useState<{
    fileId: string;
    film: AnonymousFilm | null;
  }>();
  useEffect(() => {
    if (!read) return;
    const controller = new AbortController();
    read(fileId, controller.signal).then(
      (film) => setLink({ fileId, film }),
      () => {
        if (!controller.signal.aborted) setLink({ fileId, film: null });
      }
    );
    return () => controller.abort();
  }, [read, fileId]);
  if (!read) return null;
  return link?.fileId === fileId ? link.film : undefined;
}
