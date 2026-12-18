import { lazy, Suspense, useContext } from 'react';
import { SimpleDialog } from '@/components/ui/Dialog';
import { FilmPlaceholder } from '@/features/films/FilmPlaceholder';
import { PublicFilmContext } from '@/features/films/publicFilm';
import { m } from '@/i18n';

// Only the player the page uses loads: a shared page reads the film through
// its link, the app with the reader's own access.
const FilmEmbed = lazy(() =>
  import('@/features/films/FilmEmbed').then((mod) => ({
    default: mod.FilmEmbed,
  }))
);
const PublicFilmPlayer = lazy(() =>
  import('@/features/films/PublicFilmPlayer').then((mod) => ({
    default: mod.PublicFilmPlayer,
  }))
);

/** A card's film enlarged, playing, fitted inside the dialog's box. */
export default function CardFilmDialog({
  fileId,
  name,
  onClose,
}: {
  fileId: string;
  name?: string;
  onClose: () => void;
}) {
  const shared = useContext(PublicFilmContext);
  return (
    <SimpleDialog
      onClose={onClose}
      open
      title={name || m.file_kind_film()}
      width={880}
    >
      <div className="aspect-[4/3] max-h-[70dvh] w-full sm:aspect-[16/10]">
        <Suspense fallback={<FilmPlaceholder hideControls />}>
          {shared ? (
            <PublicFilmPlayer contain fileId={fileId} />
          ) : (
            <FilmEmbed contain fileId={fileId} />
          )}
        </Suspense>
      </div>
    </SimpleDialog>
  );
}
