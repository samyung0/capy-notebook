import { createContext, useContext, useEffect, useState } from 'react';
import type { AnonymousFilm } from '@/api/types';

/** A signed-out page's read of a film it shows, through the page's own link:
 * a note (including its embedded items), a quiz or a set.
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

/** When a refused film is read once more (`usePublicFilm`'s `live`). */
const LATE_LINK_MS = 3000;

/** The film as the page's link reads it, read afresh: its play link is
 * short-lived. Undefined while read, null when the page may not show it.
 * `live`, an item others edit: one they just put there can arrive before its
 * link is saved, so a refused one is read once more. */
export function usePublicFilm(fileId: string, live = false) {
  const read = useContext(PublicFilmContext);
  return useFilmRead(read, fileId, live ? 'live' : 'afresh');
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
  how: 'afresh' | 'live' | 'still' | 'stillRetried'
): AnonymousFilm | null | undefined {
  const [link, setLink] = useState<{
    fileId: string;
    film: AnonymousFilm | null;
  }>();
  useEffect(() => {
    if (!read) return;
    const controller = new AbortController();
    let late: ReturnType<typeof setTimeout> | undefined;
    const load = (again: boolean) =>
      (how === 'still' || how === 'stillRetried'
        ? readStill(read, fileId, how === 'stillRetried')
        : read(fileId, controller.signal)
      ).then(
        (film) => {
          if (!controller.signal.aborted) setLink({ fileId, film });
        },
        () => {
          if (controller.signal.aborted) return;
          setLink({ fileId, film: null });
          if (again) late = setTimeout(() => void load(false), LATE_LINK_MS);
        }
      );
    void load(how === 'live');
    return () => {
      controller.abort();
      clearTimeout(late);
    };
  }, [read, fileId, how]);
  if (!read) return null;
  return link?.fileId === fileId ? link.film : undefined;
}
