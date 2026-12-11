// Capy (vendor/blocksuite/README.md, local change 89): an element's figure, its
// box with what it draws past it (a shape's marks), which the selection box,
// resizing, turning, the grid (so the hit candidates) and the renderer's
// culling take as the element; a press takes it only on what it draws there
// (a shape's `includesPoint`).
import type { IBound, XYWH } from '@blocksuite/global/gfx';

/** An element that may draw past its box: `drawnXYWH` is that drawing's box in
 * its own unrotated frame, relative to its top left, in model units. */
export type Drawing = IBound & { readonly drawnXYWH?: XYWH | null };

type Known = {
  x: number;
  y: number;
  w: number;
  h: number;
  rotate: number;
  drawn: XYWH;
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  frame: IBound;
};
const known = new WeakMap<object, Known>();

/**
 * The element's figure: its box united with what it draws past it, as a box
 * turned by the element's turn about its own middle (so `getBoundWithRotation`
 * reads it as it reads an element). The element itself when it draws inside
 * its box, so most elements cost nothing; a figure is kept while nothing it is
 * made from changes, as the renderer asks every frame.
 */
export function figureOf(element: Drawing): IBound {
  const drawn = element.drawnXYWH;
  if (!drawn) return element;
  const { x, y, w, h } = element;
  const rotate = element.rotate ?? 0;
  const [dx, dy, dw, dh] = drawn;
  const left = Math.min(0, dx);
  const top = Math.min(0, dy);
  const right = Math.max(w, dx + dw);
  const bottom = Math.max(h, dy + dh);
  if (left === 0 && top === 0 && right === w && bottom === h) return element;

  const last = known.get(element);
  if (
    last &&
    last.x === x &&
    last.y === y &&
    last.w === w &&
    last.h === h &&
    last.rotate === rotate &&
    (last.drawn === drawn ||
      (last.dx === dx && last.dy === dy && last.dw === dw && last.dh === dh))
  )
    return last.frame;

  // The figure's middle, from the box's, turned with the element.
  const fw = right - left;
  const fh = bottom - top;
  const ox = (left + right - w) / 2;
  const oy = (top + bottom - h) / 2;
  const rad = (rotate * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = x + w / 2 + ox * cos - oy * sin;
  const cy = y + h / 2 + ox * sin + oy * cos;
  const frame = { x: cx - fw / 2, y: cy - fh / 2, w: fw, h: fh, rotate };
  known.set(element, { x, y, w, h, rotate, drawn, dx, dy, dw, dh, frame });
  return frame;
}

/**
 * Where an element's box goes when its figure (`from`, as `figureOf` gave it)
 * is scaled by `scaleX` and `scaleY` into `to` (both unturned, turned by
 * `rotate` about their middles): the box keeps its place in the figure, as the
 * drawing past it is kept relative to the box. A negative scale (a handle
 * dragged across) puts the box on the other side.
 */
export function boxInFigure(
  box: IBound,
  from: IBound,
  to: IBound,
  scaleX: number,
  scaleY: number,
  rotate: number
): IBound {
  // The box's middle from the figure's, in their unturned frame.
  const rad = (rotate * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const wx = box.x + box.w / 2 - (from.x + from.w / 2);
  const wy = box.y + box.h / 2 - (from.y + from.h / 2);
  const lx = (wx * cos + wy * sin) * scaleX;
  const ly = (-wx * sin + wy * cos) * scaleY;
  const w = Math.abs(box.w * scaleX);
  const h = Math.abs(box.h * scaleY);
  const cx = to.x + to.w / 2 + lx * cos - ly * sin;
  const cy = to.y + to.h / 2 + lx * sin + ly * cos;
  return { x: cx - w / 2, y: cy - h / 2, w, h, rotate };
}
