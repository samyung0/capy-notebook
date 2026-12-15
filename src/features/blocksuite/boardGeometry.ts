import { BOARD_CATALOG } from '@/api/board.generated';
import type { Vec } from '@/features/graph/model';

export { curvePieces } from '@/features/graph/curves';
export { snapTo, tidy } from '@/features/graph/marks';
export type { Vec } from '@/features/graph/model';
export { minorStep, ticks } from '@/features/graph/view';

/** Degrees clockwise from 12 o'clock, to the nearest degree, as a protractor reads. */
export function clockAngle(centre: Vec, point: Vec) {
  return Math.round(pointerAngle(centre, point));
}

/** Keep the fractional position when picking a slice between spokes. */
export function pointerAngle([cx, cy]: Vec, [x, y]: Vec) {
  const degrees = (Math.atan2(x - cx, y - cy) * 180) / Math.PI;
  return (degrees + 360) % 360;
}

export type Box = { h: number; w: number; x: number; y: number };

/** The smallest box around them all. */
export function unite(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.w));
  const bottom = Math.max(...boxes.map((box) => box.y + box.h));
  return { h: bottom - y, w: right - x, x, y };
}

/** The marking image's longest side, drawn at the size the marking model reads (Epo
 * 2026-11-06, 1,568 px): 42-47% smaller than drawing at 2,400 px and shrinking later. */
export const {
  MARKING_IMAGE_SIDE: IMAGE_SIDE_MAX,
  ANSWER_AREA_WIDTH: AREA_W,
  ANSWER_AREA_HEIGHT: AREA_H,
} = BOARD_CATALOG.limits;
/** The strength of a question's parts over white in the marking image: at 0.4
 * the grader still credited a worked example in the student's pen colour, at
 * 0.25 none and the teacher's text reads (Epo 2026-11-23, grading bench). */
export const QUESTION_FADE = BOARD_CATALOG.limits.QUESTION_FADE_PERCENT / 100;

/* A question board's answer area (Canvas parts, Epo 2026-11-23): a fixed 1,920 ×
 * 1,200 box whose top left the page block keeps (`prop:area`, the board catalog's
 * `area` prop, question boards only), so a saved board carries it into its copies,
 * its previews and its marking image, which draw exactly what lies inside it. A
 * board that stores none has it at (0, 0). */

/** The page block's key for the area's top left. */
export const AREA_PROP = 'prop:area';

/** The area's box from what the page block stores (`[x, y]`, checked by the
 * board's rules), at (0, 0) when it stores none. */
export function areaBox(stored: unknown): Box {
  const [x, y] = Array.isArray(stored) ? (stored as number[]) : [0, 0];
  return { h: AREA_H, w: AREA_W, x, y };
}
