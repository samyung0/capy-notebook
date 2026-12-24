import { lazy, Suspense, useSyncExternalStore } from 'react';
import type { FilmDisplay } from '@/api/types';
import { CannotShow } from '@/features/materials/CannotShow';
import { m } from '@/i18n';
import { FilmPlaceholder } from './FilmPlaceholder';
import { usePublicFilm } from './publicFilm';

const FilmView = lazy(() => import('./FilmView'));

function watchTheme(update: () => void) {
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { attributeFilter: ['class'] });
  return () => observer.disconnect();
}

/** A film on a shared page, read through the page's link
 * (`PublicFilmContext`): a shared note's film block, or a card's film in its
 * dialog (`contain`, fitted inside the dialog's box); in the app, one read
 * through the item that shows it (`live`). Client only. */
export function PublicFilmPlayer({
  contain,
  fileId,
  hideControls,
  live,
  transparent,
}: Partial<FilmDisplay> & {
  contain?: boolean;
  fileId: string;
  live?: boolean;
}) {
  const link = usePublicFilm(fileId, live);
  const dark = useSyncExternalStore(watchTheme, () =>
    document.documentElement.classList.contains('dark')
  );
  if (link === null) return <CannotShow label={m.film_cannot_show()} />;
  if (!link) return <FilmPlaceholder hideControls={hideControls} />;
  const hidden = hideControls ?? link.filmDisplay?.hideControls ?? false;
  return (
    <Suspense fallback={<FilmPlaceholder hideControls={hidden} />}>
      <FilmView
        contain={contain}
        dark={dark}
        display={{
          hideControls: hidden,
          transparent: transparent ?? link.filmDisplay?.transparent ?? false,
        }}
        embedded
        id={fileId}
        name={m.file_kind_film()}
        still={link.thumbnailUrl}
        url={link.url}
      />
    </Suspense>
  );
}
