import { useNavigate } from '@tanstack/react-router';
import { lazy, type ReactNode, Suspense, useRef, useState } from 'react';
import { useFile, useFileLinks } from '@/api/hooks';
import type { FilmDisplay } from '@/api/types';
import { useNearScreen } from '@/features/collaboration/useNearScreen';
import { FilmPlaceholder } from '@/features/films/FilmPlaceholder';
import { PublicFilmPlayer } from '@/features/films/PublicFilmPlayer';
import { PublicFilmContext } from '@/features/films/publicFilm';
import { CannotShow } from '@/features/materials/CannotShow';
import { mediaWidth } from '@/features/materials/document';
import { MediaFrame } from '@/features/materials/MediaFrame';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';
import type { FilmForm } from './cmv';
import { originalDisplay } from './FilmSettings';
import { FilmStillFallback } from './FilmStillFallback';
import { useItemFilmRead } from './ItemFilms';

const FilmView = lazy(() => import('./FilmView'));

/** A film shown in place, view-only: a note's film block, a canvas card (Epo
 * 2026-11-27). A live link to its file, read with the reader's own access: a
 * film they cannot open, or one in the Trash, says it can't be shown, and its
 * restore brings it back. One their access refuses in a note or set they view
 * plays through the item (`useItemFilmRead`, Epo 2026-12-18). The player and
 * its file load only while it is on screen. */
export function FilmEmbed({
  contain = false,
  fileId,
  hideControls,
  transparent,
  width,
  onWidthChange,
  toolbar,
}: Partial<FilmDisplay> & {
  width?: string;
  onWidthChange?: (width: string) => void;
  toolbar?: (props: {
    open?: () => void;
    display: FilmDisplay;
    form?: FilmForm;
  }) => ReactNode;
  /** Fit inside the container's box (a canvas card), not its width. */
  contain?: boolean;
  fileId: string;
}) {
  const navigate = useNavigate();
  const [form, setForm] = useState<FilmForm>();
  const box = useRef<HTMLDivElement>(null);
  // Only on screen: each drawn film's player holds hundreds of MB, and the
  // engine's heap keeps its high-water mark (bench/manim/reports/
  // 2026-11-27-note-films-memory.md). Scrolling back resumes where it was.
  const { near } = useNearScreen(box, { lingerMs: 3000, margin: '0px' });
  const {
    data: file,
    error,
    isError: unreadable,
    isPending: reading,
  } = useFile(near ? fileId : null, { errorBoundary: false });
  // Kept once refused, also while off screen, where it shows the placeholder.
  const throughItem = useItemFilmRead(fileId, error);
  const readable = !!file && !file.trash && file.kind === 'film';
  const {
    data: links,
    isError: linkFailed,
    refetch,
  } = useFileLinks(readable ? fileId : '', { errorBoundary: false });
  const gone = unreadable || linkFailed || (!!file && !readable);
  const defaults = file?.filmDisplay ?? originalDisplay;
  const display = {
    hideControls: hideControls ?? defaults.hideControls,
    transparent: transparent ?? defaults.transparent,
  };
  const loading = (
    <FilmPlaceholder hideControls={contain || display.hideControls} />
  );
  const player = (
    <div
      className={cn(contain && 'size-full')}
      contentEditable={false}
      data-film-id={fileId}
      ref={box}
    >
      {throughItem ? (
        near ? (
          <PublicFilmContext.Provider value={throughItem}>
            <PublicFilmPlayer
              contain={contain}
              fileId={fileId}
              hideControls={hideControls}
              live
              transparent={transparent}
            />
          </PublicFilmContext.Provider>
        ) : (
          loading
        )
      ) : linkFailed &&
        readable &&
        !unreadable &&
        !file.lostAccess &&
        file.thumbnailUrl ? (
        <FilmStillFallback
          contain={contain}
          name={file.name}
          still={file.thumbnailUrl}
        />
      ) : gone ? (
        <CannotShow label={m.film_cannot_show()} />
      ) : near && !reading && links ? (
        <Suspense fallback={loading}>
          <FilmView
            contain={contain}
            display={display}
            embedded
            id={fileId}
            key={links.url}
            name={file?.name ?? ''}
            onForm={toolbar ? setForm : undefined}
            onRetry={() => void refetch()}
            sha={links.sourceSHA256}
            still={file?.thumbnailUrl}
            url={links.url}
          />
        </Suspense>
      ) : (
        loading
      )}
    </div>
  );

  if (contain) return player;
  const open =
    readable && !file.lostAccess
      ? () =>
          void (file.workspaceId
            ? navigate({
                params: { workspaceId: file.workspaceId },
                search: { file: file.id },
                to: '/workspaces/$workspaceId',
              })
            : navigate({ params: { fileId: file.id }, to: '/files/$fileId' }))
      : undefined;
  return (
    <MediaFrame
      fill
      interactive
      onWidthChange={onWidthChange}
      toolbar={toolbar?.({ display, form: readable ? form : undefined, open })}
      width={mediaWidth(width)}
    >
      {player}
    </MediaFrame>
  );
}
