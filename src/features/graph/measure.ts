/* Measured labels (Epo 2026-12-05, L1): an angle's size and a segment's
 * length, read on the plane as the elements are drawn, so a dragged point
 * updates them. A student's answer board offers neither (the editor's
 * `measures`), as a measured value would answer the question. */
import { type GraphElement, LABEL_OFFSET_MAX, type Vec } from './model';

/** Label offsets are drawing pixels, with y down, independent of the graph's units. */
export function offsetLabel(
  { labelOffset }: { labelOffset?: Vec },
  x: number,
  y: number
) {
  return { x: x + (labelOffset?.[0] ?? 0), y: y + (labelOffset?.[1] ?? 0) };
}

export function nudgedLabel(
  offset: Vec | undefined,
  [dx, dy]: Vec
): Vec | undefined {
  const clamp = (n: number) =>
    Math.min(LABEL_OFFSET_MAX, Math.max(-LABEL_OFFSET_MAX, n));
  const x = clamp((offset?.[0] ?? 0) + dx);
  const y = clamp((offset?.[1] ?? 0) + dy);
  return x || y ? [x, y] : undefined;
}

type Angle = Extract<GraphElement, { type: 'angle' }>;
type Segment = Extract<GraphElement, { type: 'segment' }>;

/** The angle at `vertex` from `first` to `second` in degrees: under 180°, or
 * round the other way when `reflex`. */
export function angleDegrees(
  first: Vec,
  vertex: Vec,
  second: Vec,
  reflex = false
) {
  const a: Vec = [first[0] - vertex[0], first[1] - vertex[1]];
  const b: Vec = [second[0] - vertex[0], second[1] - vertex[1]];
  const turn = Math.abs(
    Math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])
  );
  const degrees = (turn * 180) / Math.PI;
  return reflex ? 360 - degrees : degrees;
}

/** An arc's or sector's circle and sweep: its radius is the first point's
 * distance, and it turns counterclockwise from `start` to `end` (radians,
 * `end` above `start`): from the first point round to the second, or the
 * other way round when `clockwise`. */
export function arcSweep(center: Vec, from: Vec, to: Vec, clockwise = false) {
  const r = Math.hypot(from[0] - center[0], from[1] - center[1]);
  const angle = ([x, y]: Vec) => Math.atan2(y - center[1], x - center[0]);
  const start = angle(clockwise ? to : from);
  let end = angle(clockwise ? from : to);
  if (end <= start) end += Math.PI * 2;
  return { end, r, start };
}

/** An angle's arcs on screen: from its first arm's direction `a1` turning
 * `sweep` radians (negative clockwise) to its second arm, the way under 180°
 * or, when `reflex`, the rest of the turn. `u1` and `u2` are the arms'
 * directions in screen pixels. */
export function angleSweep(u1: Vec, u2: Vec, reflex = false) {
  const a1 = Math.atan2(u1[1], u1[0]);
  let sweep = Math.atan2(u2[1], u2[0]) - a1;
  if (sweep > Math.PI) sweep -= Math.PI * 2;
  if (sweep < -Math.PI) sweep += Math.PI * 2;
  if (reflex) sweep -= Math.sign(sweep || 1) * Math.PI * 2;
  return { a1, sweep };
}

/** To a tenth, without a trailing `.0`: `60°`, `37.5°`. */
export const degreesText = (degrees: number) =>
  `${Number(degrees.toFixed(1))}°`;

/** To a hundredth, without trailing zeros: `5`, `3.61`. */
export const lengthText = (length: number) => `${Number(length.toFixed(2))}`;

/** An angle's label as drawn: its size, its typed text, or none. */
export function angleLabel(angle: Angle, points: ReadonlyMap<string, Vec>) {
  if (!angle.measure) return angle.label ?? '';
  const [first, vertex, second] = angle.points.map((id) => points.get(id));
  return first && vertex && second
    ? degreesText(angleDegrees(first, vertex, second, angle.reflex))
    : '';
}

/** A segment's label as drawn: its length, its typed text, or none. */
export function segmentLabel(
  segment: Segment,
  points: ReadonlyMap<string, Vec>
) {
  if (!segment.measure) return segment.label ?? '';
  const [a, b] = segment.points.map((id) => points.get(id));
  return a && b ? lengthText(Math.hypot(b[0] - a[0], b[1] - a[1])) : '';
}
