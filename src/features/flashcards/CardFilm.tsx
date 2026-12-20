import { lazy, type ReactNode, Suspense, useContext, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { FilmPlaceholder } from '@/features/films/FilmPlaceholder';
import {
  PublicFilmContext,
  usePublicFilmStill,
} from '@/features/films/publicFilm';
import { CannotShow } from '@/features/materials/CannotShow';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

// The app's read of the file and the dialog's player load only where used:
// a shared page holds no API client, and a card never plays its film.
const AppFilmFile = lazy(() => import('./AppFilmFile'));
const CardFilmDialog = lazy(() => import('./CardFilmDialog'));

/** What a card shows of its film: its still, or that it can't be shown. */
export type FilmStillRead = { gone?: boolean; name?: string; still?: string };

/** A card's film never plays on the card (Epo 2026-12-18, "Always open to
 * play"): its still frame with a play button, which opens the film enlarged
 * in a dialog. The flip or edit around it ignores the button (FaceAction). A
 * film the reader cannot open, or one in the Trash, says it can't be shown. */
export function CardFilm({
  className,
  fileId,
}: {
  className?: string;
  fileId: string;
}) {
  const shared = useContext(PublicFilmContext);
  const [open, setOpen] = useState<{ name?: string } | null>(null);
  const still = (read: FilmStillRead = {}) => (
    <FilmStill
      className={className}
      onPlay={() => setOpen({ name: read.name })}
      read={read}
    />
  );
  return (
    <>
      {shared ? (
        <PublicFilmFile fileId={fileId}>{still}</PublicFilmFile>
      ) : (
        <Suspense fallback={still()}>
          <AppFilmFile fileId={fileId}>{still}</AppFilmFile>
        </Suspense>
      )}
      {open && (
        <Suspense fallback={null}>
          <CardFilmDialog
            fileId={fileId}
            name={open.name}
            onClose={() => setOpen(null)}
          />
        </Suspense>
      )}
    </>
  );
}

function PublicFilmFile({
  children,
  fileId,
}: {
  children: (read: FilmStillRead) => ReactNode;
  fileId: string;
}) {
  const link = usePublicFilmStill(fileId);
  return children({ gone: link === null, still: link?.thumbnailUrl });
}

function FilmStill({
  className,
  onPlay,
  read,
}: {
  className?: string;
  onPlay: () => void;
  read: FilmStillRead;
}) {
  // A still whose link lapsed shows the placeholder instead.
  const [broken, setBroken] = useState<string>();
  if (read.gone)
    return (
      <CannotShow
        className={cn('py-2 text-center', className)}
        label={m.film_cannot_show()}
      />
    );
  const still = read.still === broken ? undefined : read.still;
  return (
    <button
      aria-haspopup="dialog"
      aria-label={m.flashcards_play_film()}
      className={cn(
        'group/film relative flex aspect-video items-center justify-center overflow-hidden focus-visible:outline-2 focus-visible:outline-action focus-visible:outline-offset-2',
        className
      )}
      onClick={(event) => {
        // Never the card's flip or edit as well.
        event.stopPropagation();
        onPlay();
      }}
      type="button"
    >
      {still ? (
        <img
          alt=""
          className="size-full object-contain"
          onError={() => setBroken(still)}
          src={still}
        />
      ) : (
        <span className="absolute inset-0">
          <FilmPlaceholder hideControls />
        </span>
      )}
      <span className="absolute grid size-11 place-items-center rounded-full bg-black/55 text-white transition-colors group-hover/film:bg-black/70 [&>svg]:fill-current">
        <Icon name="play" size={20} />
      </span>
    </button>
  );
}
