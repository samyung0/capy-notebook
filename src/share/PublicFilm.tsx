import type { FilmDisplay } from '@/api/types';
import { PublicFilmPlayer } from '@/features/films/PublicFilmPlayer';
import { StaticFilm } from '@/features/materials/staticViews';

type Props = Partial<FilmDisplay> & { fileId: string; width?: string };

export function PublicFilm(props: Props) {
  return (
    <StaticFilm
      fileId={props.fileId}
      hideControls={props.hideControls}
      width={props.width}
    >
      <PublicFilmPlayer
        fileId={props.fileId}
        hideControls={props.hideControls}
        transparent={props.transparent}
      />
    </StaticFilm>
  );
}
