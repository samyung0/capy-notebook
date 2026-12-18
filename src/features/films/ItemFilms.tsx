import { type ReactNode, useMemo } from 'react';
import { api } from '@/api/client';
import type { AnonymousFilm } from '@/api/types';
import { ItemFilmContext } from './publicFilm';

/** The films the note or set `materialId` links, read through the item for a
 * reader who may view it but not the film's file (Epo 2026-12-18): a shared
 * item opened by its link. Members read their own way first (`FilmEmbed`,
 * `AppFilmFile`). None for an item that is gone (null: an attempt's deleted
 * set). */
export function ItemFilms({
  children,
  materialId,
}: {
  children: ReactNode;
  materialId: string | null;
}) {
  const read = useMemo(
    () =>
      materialId
        ? (fileId: string, signal: AbortSignal) =>
            api.get<AnonymousFilm>(
              `/materials/${encodeURIComponent(materialId)}/films/${encodeURIComponent(fileId)}`,
              { signal }
            )
        : null,
    [materialId]
  );
  return (
    <ItemFilmContext.Provider value={read}>{children}</ItemFilmContext.Provider>
  );
}
