import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useFile, useFileLinks, useSlideFilm } from '@/api/hooks';
import { MenuPortalContext } from '@/components/ui/DropdownMenu';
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
 * film they can't open (or one in the Trash) says it can't be shown. A copied
 * deck keeps the original's link in its bytes, so the link first resolves to
 * the film's copy in the deck's own place (Epo 2026-12-22, "Resolve through
 * the copy"); a failed resolve plays the link. Escape, the × or a press
 * outside it closes it; the frame reports its own input, and a change of the
 * stage's size moves the picture from under it.
 */
export function SlideFilm({
  deckId,
  linkId,
  onClose,
  rect,
}: {
  /** The deck file the slide is in. */
  deckId: string;
  /** The film the picture's link names. */
  linkId: string;
  /** `back`: Escape or the × closed it, so the keys go back to the slides. */
  onClose: (back: boolean) => void;
  rect: OfficeRect;
}) {
  const box = useRef<HTMLDivElement>(null);
  // its menus open inside the stage, which a show paints above everything
  const [layer, setLayer] = useState<HTMLDivElement | null>(null);
  const { data: resolved, isPending: resolving } = useSlideFilm(
    deckId,
    linkId,
    {
      errorBoundary: false,
    }
  );
  // The link's own read and playback link start with the lookup (Epo
  // 2026-12-22, "No extra wait", "Replay without waiting"): only drawing the
  // film waits for it, and a copy it answers takes its own read and link
  // after. A failed lookup plays the link. Until the lookup answers, the film
  // shows as loading.
  const fileId = resolving ? linkId : (resolved?.fileId ?? linkId);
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
  const gone =
    !resolving && (unreadable || linkFailed || (!!file && !readable));

  useEffect(() => {
    const own = () => !!box.current?.contains(document.fullscreenElement);
    const key = (event: KeyboardEvent) => {
      const target = event.target as Node;
      // Escape typed elsewhere (the chat box) is not the film's
      if (
        event.key !== 'Escape' ||
        !(target === document.body || box.current?.contains(target))
      )
        return;
      // the film's own full screen steps back to the show or the page first
      if (own()) void document.exitFullscreen().catch(() => undefined);
      else onClose(true);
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
    let size: string | null = null;
    const resized = new ResizeObserver(([entry]) => {
      if (!entry || own()) {
        size = null;
        return;
      }
      const now = `${entry.contentRect.width}x${entry.contentRect.height}`;
      if (size !== null && now !== size) onClose(false);
      size = now;
    });
    if (layer) resized.observe(layer);
    window.addEventListener('keydown', key);
    window.addEventListener('pointerdown', press, true);
    return () => {
      resized.disconnect();
      window.removeEventListener('keydown', key);
      window.removeEventListener('pointerdown', press, true);
    };
  }, [layer, onClose]);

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
      className="pointer-events-none absolute inset-0 [&>[data-radix-popper-content-wrapper]]:pointer-events-auto"
      ref={setLayer}
    >
      <MenuPortalContext.Provider value={layer}>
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
            ) : !(resolving || reading) && links ? (
              <Suspense
                fallback={<Skeleton className="size-full rounded-none" />}
              >
                <FilmView
                  embedded
                  id={fileId}
                  key={links.url}
                  name={file?.name ?? ''}
                  onClose={() => onClose(true)}
                  onRetry={() => void refetch()}
                  sha={links.sourceSHA256}
                  url={links.url}
                />
              </Suspense>
            ) : (
              <Skeleton className="size-full rounded-none" />
            )}
          </div>
        </div>
      </MenuPortalContext.Provider>
    </div>
  );
}
