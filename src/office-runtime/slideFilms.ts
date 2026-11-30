import type { ImagePrimitive, SlideDisplayList } from '@betteroffice/pptx';
import type { OfficeRect } from '@/features/files/officeProtocol';
import { parentOriginFromRuntimeUrl } from '@/features/files/officeRuntimeConfig';
import { filmLinkFileId } from '@/features/films/filmLink';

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
 * that moves the view under it closes it (todo-pptx-films.md). */
const CLOSERS = ['pointerdown', 'wheel', 'scroll', 'keydown', 'resize'];

/**
 * Reports a film picture's click (`open`), then the first input in the
 * frame after it (`close`). The click's own events are past by then.
 */
export function slideFilmReporter(
  open: (picture: LinkedPicture) => void,
  close: () => void
) {
  let stop: (() => void) | null = null;
  return (picture: LinkedPicture) => {
    if (!isFilmLink(picture.url)) return;
    stop?.();
    open(picture);
    // Capy hands the focus back after Escape or the ×: the show (or the
    // slide) that had it takes the keys again, not the frame's body.
    const had = document.activeElement;
    const end = () => {
      stop?.();
      close();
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
 * The film picture under a point of a slide (slide units), if the topmost
 * picture there plays: one of the slide's own (not its layout's or master's),
 * linked to a film, drawn as a plain rectangle (unrotated, unflipped,
 * uncropped, untiled, unmasked, not recoloured).
 */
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
    const crop = item.crop;
    const plain =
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
      !(crop?.left || crop?.top || crop?.right || crop?.bottom);
    return plain ? item : null;
  }
  return null;
}
