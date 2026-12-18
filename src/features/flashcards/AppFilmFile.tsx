import type { ReactNode } from 'react';
import { useFile } from '@/api/hooks';
import type { FilmStillRead } from './CardFilm';

/** A card film's file, read with the reader's own access (a live link, like
 * a note's film block): its saved first frame is the card's still. */
export default function AppFilmFile({
  children,
  fileId,
}: {
  children: (read: FilmStillRead) => ReactNode;
  fileId: string;
}) {
  const { data: file, isError } = useFile(fileId, { errorBoundary: false });
  const gone = isError || (!!file && (!!file.trash || file.kind !== 'film'));
  return children({ gone, name: file?.name, still: file?.thumbnailUrl });
}
