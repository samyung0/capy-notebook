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

/** Still reads per page (the provider's read lives as long as its page), one
 * per film: a card remounts its face on every flip, and each public read
 * counts against the edge's per-IP limit. */
const stills = new WeakMap<
  PublicFilmRead,
  Map<string, Promise<AnonymousFilm>>
>();

function readStill(read: PublicFilmRead, fileId: string, retry: boolean) {
  let films = stills.get(read);
  if (!films) {
    films = new Map();
    stills.set(read, films);
  }
  let film = films.get(fileId);
  if (!film) {
    // Shared by every mount, so no one mount's unmount aborts it.
    const reading = read(fileId, new AbortController().signal);
    if (retry)
      reading.catch(() => {
        if (films.get(fileId) === reading) films.delete(fileId);
      });
    film = reading;
    films.set(fileId, film);
  }
  return film;
}

/** The film as the page's link reads it, read afresh: its play link is
 * short-lived. Undefined while read, null when the page may not show it. */
export function usePublicFilm(fileId: string) {
  return useFilmRead(useContext(PublicFilmContext), fileId, 'afresh');
}

/** A card film's still (`thumbnailUrl`, an hour-stable link): read once per
 * film for the page's life. Play reads the film afresh (`usePublicFilm`). */
export function usePublicFilmStill(fileId: string) {
  return useFilmRead(useContext(PublicFilmContext), fileId, 'still');
}

/** `usePublicFilmStill` through the read of the item the reader views in the
 * app (`useItemFilmRead`), null without one. A failed read is forgotten, so
 * the next mount reads it again (Epo 2026-12-18). */
export function useItemFilmStill(read: PublicFilmRead | null, fileId: string) {
  return useFilmRead(read, fileId, 'stillRetried');
}

function useFilmRead(
  read: PublicFilmRead | null,
  fileId: string,
  how: 'afresh' | 'still' | 'stillRetried'
): AnonymousFilm | null | undefined {
  const [link, setLink] = useState<{
    fileId: string;
    film: AnonymousFilm | null;
  }>();
  useEffect(() => {
    if (!read) return;
    const controller = new AbortController();
    (how === 'afresh'
      ? read(fileId, controller.signal)
      : readStill(read, fileId, how === 'stillRetried')
    ).then(
      (film) => {
        if (!controller.signal.aborted) setLink({ fileId, film });
      },
      () => {
        if (!controller.signal.aborted) setLink({ fileId, film: null });
      }
    );
    return () => controller.abort();
  }, [read, fileId, how]);
  if (!read) return null;
  return link?.fileId === fileId ? link.film : undefined;
}
