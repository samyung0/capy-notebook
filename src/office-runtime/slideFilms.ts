import type { ImagePrimitive, SlideDisplayList } from '@betteroffice/pptx';
import type { OfficeRect } from '@/features/files/officeProtocol';
import { parentOriginFromRuntimeUrl } from '@/features/files/officeRuntimeConfig';
import { filmLinkFileId } from '@/features/films/filmLink';
import { m } from '@/i18n';

/** A click on a linked slide picture: its link and its box in this frame. */
export interface LinkedPicture {
  rect: OfficeRect;
  url: string;
}

let origin: string | null | undefined;

/** Whether a picture's link is one of Capy's film addresses: only those are
 * reported, so a deck's other links stay pictures. */
export function isFilmLink(url: string) {
  if (origin === undefined) origin = parentOriginFromRuntimeUrl();
  return !!origin && filmLinkFileId(url, origin) !== null;
}

/** What the frame's input does while Capy plays a slide's film: anything
 * that moves the view under it closes it (todo-pptx-films.md). A resize is
 * Capy's to judge: the film's own full screen resizes the window. */
const CLOSERS = ['pointerdown', 'wheel', 'scroll', 'keydown'];

/** Stops the click a closing press makes, so it closes the film only. */
function swallowClick() {
  const swallow = (event: Event) => event.stopPropagation();
  window.addEventListener('click', swallow, { capture: true, once: true });
  // a press that ends in no click (a drag) leaves nothing behind
  window.addEventListener(
    'pointerup',
    () =>
      setTimeout(() =>
        window.removeEventListener('click', swallow, { capture: true })
      ),
    { capture: true, once: true }
  );
}

/**
 * Reports a film picture's click (`open`), then the first input in the
 * frame after it (`close`). The click's own events are past by then. In the
 * show (`presenting`), the press that closes the film doesn't also step.
 */
export function slideFilmReporter(
  open: (picture: LinkedPicture) => void,
  close: () => void,
  presenting: () => boolean
) {
  let stop: (() => void) | null = null;
  return (picture: LinkedPicture) => {
    if (!isFilmLink(picture.url)) return;
    stop?.();
    open(picture);
    // Capy hands the focus back after Escape or the ×: the show (or the
    // slide) that had it takes the keys again, not the frame's body.
    const had = document.activeElement;
    const end = (event: Event) => {
      stop?.();
      close();
      if (event.type === 'pointerdown' && presenting()) swallowClick();
    };
    const back = () => {
      if (
        document.activeElement === document.body &&
        had instanceof HTMLElement
      )
        had.focus({ preventScroll: true });
    };
    for (const type of CLOSERS)
      window.addEventListener(type, end, { capture: true, passive: true });
    window.addEventListener('focus', back);
    stop = () => {
      for (const type of CLOSERS)
        window.removeEventListener(type, end, { capture: true });
      window.removeEventListener('focus', back);
      stop = null;
    };
  };
}

/**
 * Whether a slide picture plays its film: one of the slide's own (not its
 * layout's or master's), linked to a film, drawn as a plain rectangle
 * (unrotated, unflipped, uncropped, untiled, unmasked, not recoloured). Every
 * path asks it: View's canvas, the editor's Ctrl/Cmd-click and Play film, and
 * the show (BetterOffice's `linkedPictureAction`).
 */
export function playsFilm(item: ImagePrimitive) {
  const crop = item.crop;
  return (
    !!item.link &&
    isFilmLink(item.link) &&
    !!item.shapeId?.startsWith('slide:') &&
    !item.transform?.rotationDeg &&
    !item.transform?.flipH &&
    !item.transform?.flipV &&
    !item.path &&
    !item.tile &&
    // Google Slides writes an opaque alpha on every picture
    !item.effects?.some((effect) => effect.kind !== 'alpha') &&
    !(crop?.left || crop?.top || crop?.right || crop?.bottom)
  );
}

/** The film picture under a point of a slide (slide units), if the topmost
 * picture there plays. */
export function filmPictureAt(
  frame: SlideDisplayList,
  x: number,
  y: number
): ImagePrimitive | null {
  for (let k = frame.primitives.length - 1; k >= 0; k--) {
    const item = frame.primitives[k];
    if (
      item?.kind !== 'image' ||
      x < item.x ||
      y < item.y ||
      x > item.x + item.w ||
      y > item.y + item.h
    )
      continue;
    return playsFilm(item) ? item : null;
  }
  return null;
}

/** BetterOffice's `linkedPictureAction`: the editor's menu item and the
 * show's click for a picture that plays its film, nothing for the rest. */
export const playFilmAction = (picture: ImagePrimitive) =>
  playsFilm(picture) ? m.files_office_pptx_play_film() : null;
