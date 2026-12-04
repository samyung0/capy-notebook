/* Measured labels (Epo 2026-12-05, L1): an angle's size and a segment's
 * length, read on the plane as the elements are drawn, so a dragged point
 * updates them. A student's answer board offers neither (the editor's
 * `measures`), as a measured value would answer the question. */
import type { GraphElement, Vec } from './model';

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
