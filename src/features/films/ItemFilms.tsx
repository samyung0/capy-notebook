import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
} from 'react';
import { api } from '@/api/client';
import type { AnonymousFilm } from '@/api/types';
import { isAccessRefused } from '@/features/collaboration/accessLostNotice';
import type { PublicFilmRead } from './publicFilm';

/** The note or set the reader views: its read of the films it links, and the
 * films the reader's own read refused while it is open. */
type ItemFilmRead = { read: PublicFilmRead; refused: Set<string> };

const ItemFilmContext = createContext<ItemFilmRead | null>(null);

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
  const item = useMemo(
    () =>
      materialId
        ? {
            read: (fileId: string, signal: AbortSignal) =>
              api.get<AnonymousFilm>(
                `/materials/${encodeURIComponent(materialId)}/films/${encodeURIComponent(fileId)}`,
                { signal }
              ),
            refused: new Set<string>(),
          }
        : null,
    [materialId]
  );
  return (
    <ItemFilmContext.Provider value={item}>{children}</ItemFilmContext.Provider>
  );
}

/** The viewed item's read for `fileId` once the reader's own read of the file
 * is refused (403/404; not a limit, a server error or being offline), or null.
 * The refusal is kept per film while the item is open (Epo 2026-12-18), so
 * neither a refetch of the own read nor another mount of the same film drops
 * or restarts a film playing through the item. */
export function useItemFilmRead(fileId: string, ownError: unknown) {
  const item = useContext(ItemFilmContext);
  const refused =
    !!item && (item.refused.has(fileId) || isAccessRefused(ownError));
  useEffect(() => {
    if (refused) item?.refused.add(fileId);
  }, [item, fileId, refused]);
  return refused ? (item?.read ?? null) : null;
}
