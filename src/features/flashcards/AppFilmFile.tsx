import type { ReactNode } from 'react';
import { useFile } from '@/api/hooks';
import { useItemFilmRead } from '@/features/films/ItemFilms';
import { useItemFilmStill } from '@/features/films/publicFilm';
import type { FilmStillRead } from './CardFilm';

/** A card film's file, read with the reader's own access (a live link, like
 * a note's film block): its saved first frame is the card's still. One their
 * access refuses in a note or set they view reads through the item, as its
 * dialog's player does (`FilmEmbed`, Epo 2026-12-18). */
export default function AppFilmFile({
  children,
  fileId,
}: {
  children: (read: FilmStillRead) => ReactNode;
  fileId: string;
}) {
  const {
    data: file,
    error,
    isError,
  } = useFile(fileId, { errorBoundary: false });
  const throughItem = useItemFilmRead(fileId, error);
  const film = useItemFilmStill(throughItem, fileId);
  if (throughItem)
    return children({ gone: film === null, still: film?.thumbnailUrl });
  const gone = isError || (!!file && (!!file.trash || file.kind !== 'film'));
  return children({ gone, name: file?.name, still: file?.thumbnailUrl });
}
