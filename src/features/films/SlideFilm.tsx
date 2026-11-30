import { lazy, Suspense, useEffect, useRef } from 'react';
import { useFile, useFileLinks } from '@/api/hooks';
import { Skeleton } from '@/components/ui/feedback';
import type { OfficeRect } from '@/features/files/officeProtocol';
import { CannotShow } from '@/features/materials/CannotShow';
import { m } from '@/i18n';
import { cn } from '@/lib/cn';

const FilmView = lazy(() => import('./FilmView'));

/** The Keyboard Lock API (Chromium), not in TypeScript's DOM types. */
interface KeyboardLock {
  lock: (keys: string[]) => Promise<void>;
  unlock: () => void;
}

/** Narrower than this, a slide's picture has no room for the film's bar: the
 * film opens larger over the slide view instead (the mock's phone case). */
const MIN_IN_PLACE = 320;

/**
 * A slide picture's film, played over the picture in the slide frame (Epo
 * 2026-11-30, "in place A"): the file read with the reader's own access, so a
 * film they can't open (or one in the Trash) says it can't be shown. Escape,
 * the × or a press outside it closes it; the frame reports its own input.
 */
export function SlideFilm({
  fileId,
  onClose,
  rect,
}: {
  fileId: string;
  /** `back`: Escape or the × closed it, so the keys go back to the slides. */
  onClose: (back: boolean) => void;
  rect: OfficeRect;
}) {
  const box = useRef<HTMLDivElement>(null);
  const {
    data: file,
    isError: unreadable,
    isPending: reading,
  } = useFile(fileId, { errorBoundary: false });
  const readable = !!file && !file.trash && file.kind === 'film';
  const {
    data: links,
    isError: linkFailed,
    refetch,
  } = useFileLinks(readable ? fileId : '', { errorBoundary: false });
  const gone = unreadable || linkFailed || (!!file && !readable);

  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose(true);
    };
    const press = (event: PointerEvent) => {
      const target = event.target as Element;
      // its own menus (speed, ⋮) open in a portal outside its box
      if (
        !box.current?.contains(target) &&
        !target.closest?.('[data-radix-popper-content-wrapper]')
      )
        onClose(false);
    };
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', press, true);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', press, true);
    };
  }, [onClose]);

  // In a show's full screen, Escape closes the film and leaves the show on:
  // Chromium hands a held Escape to the page (holding it still leaves).
  useEffect(() => {
    const keyboard = (navigator as { keyboard?: KeyboardLock }).keyboard;
    if (!(document.fullscreenElement && keyboard)) return;
    keyboard.lock(['Escape']).catch(() => undefined);
    return () => keyboard.unlock();
  }, []);

  const inPlace = rect.width >= MIN_IN_PLACE;
  return (
    <div
      className={cn(
        'absolute inset-0 overflow-hidden',
        inPlace
          ? 'pointer-events-none'
          : 'grid place-items-center bg-black/55 p-4'
      )}
    >
      <div
        className={cn(
          'pointer-events-auto bg-black',
          inPlace ? 'absolute' : 'relative w-full max-w-160'
        )}
        ref={box}
        style={
          inPlace
            ? {
                height: rect.height,
                left: rect.x,
                top: rect.y,
                width: rect.width,
              }
            : { aspectRatio: rect.width / rect.height }
        }
      >
        {gone ? (
          <CannotShow label={m.film_cannot_show()} />
        ) : !reading && links ? (
          <Suspense fallback={<Skeleton className="size-full rounded-none" />}>
            <FilmView
              embedded
              key={links.url}
              name={file?.name ?? ''}
              onClose={() => onClose(true)}
              onRetry={() => void refetch()}
              url={links.url}
            />
          </Suspense>
        ) : (
          <Skeleton className="size-full rounded-none" />
        )}
      </div>
    </div>
  );
}
