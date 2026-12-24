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

/** The item the reader views: its read of the films it links, and the films
 * the reader's own read refused while it is open. */
type ItemFilmRead = { read: PublicFilmRead; refused: Set<string> };

const ItemFilmContext = createContext<ItemFilmRead | null>(null);

/** The films the item `materialId` (a note, set, quiz or canvas) or the graded
 * quiz `assignmentId` links, read through it for a reader who may view it but
 * not the film's file (Epo 2026-12-24: whoever can open the item plays its
 * films). They read their own way first (`FilmEmbed`, `AppFilmFile`). None for
 * an item that is gone (null: an attempt's deleted set). */
export function ItemFilms({
  children,
  ...item
}: { children: ReactNode } & (
  | { materialId: string | null }
  | { assignmentId: string }
)) {
  const path =
    'assignmentId' in item
      ? `/assignments/${encodeURIComponent(item.assignmentId)}`
      : item.materialId && `/materials/${encodeURIComponent(item.materialId)}`;
  const read = useMemo(
    () =>
      path
        ? {
            read: (fileId: string, signal: AbortSignal) =>
              api.get<AnonymousFilm>(
                `${path}/films/${encodeURIComponent(fileId)}`,
                { signal }
              ),
            refused: new Set<string>(),
          }
        : null,
    [path]
  );
  return (
    <ItemFilmContext.Provider value={read}>{children}</ItemFilmContext.Provider>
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
