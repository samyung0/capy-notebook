/* A canvas shape's marks (Epo 2026-12-06, N1): points, segments, arcs,
 * sectors, angles and labels on a circle or a flat polygon from Shapes, the
 * plane's own marks with its bars and limits, stored on the shape and drawn
 * over it. A point is stored by where it sits on the outline (an angle round
 * a circle, a share of a polygon's side), at a circle's centre or on a
 * corner, so it cannot leave the outline and follows it as the shape is
 * resized. Labels are stored as shares of the shape's box. The editor sees
 * them as graph elements in the shape's own frame: its middle at (0, 0), y up,
 * inside the stroke's middle as BlockSuite draws it. A polygon's unit is a
 * board pixel; a circle is a round one as wide as the box's mean side,
 * stretched with the box where it is drawn, so its arcs and sectors keep to
 * its outline however it is resized. */
import * as limits from '@/api/limits.generated';
import type { GraphElement, Vec } from '@/features/graph/model';
import type { Tool } from '@/features/graph/tools';
import { graphElementSchema } from '@/features/questions/validation';

/** The shapes that take marks: a circle and the flat polygons. */
export const MARKED_SHAPES = [
  'ellipse',
  'rect',
  'triangle',
  'diamond',
  'rightTriangle',
  'parallelogram',
  'trapezium',
  'pentagon',
  'hexagon',
] as const;
export type MarkedShape = (typeof MARKED_SHAPES)[number];
type Polygonal = Exclude<MarkedShape, 'ellipse'>;

export const isMarkedShape = (value: unknown): value is MarkedShape =>
  (MARKED_SHAPES as readonly unknown[]).includes(value);

/** Whether a shape takes marks: a rounded rectangle's corners are curves, so
 * it has none to stand on. */
export const takesMarks = (shape: { radius: number; shapeType: string }) =>
  isMarkedShape(shape.shapeType) &&
  !(shape.shapeType === 'rect' && shape.radius > 0);

/** The polygon shape types' corners as fractions of their box: BlockSuite's
 * `POLYGON_SHAPES` (vendored local change 46), copied so a preview loads no
 * editor; boardPreview.test.ts checks they match. */
export const POLYGON_CORNERS = {
  hexagon: [
    [0.25, 0],
    [0.75, 0],
    [1, 0.5],
    [0.75, 1],
    [0.25, 1],
    [0, 0.5],
  ],
  parallelogram: [
    [0.25, 0],
    [1, 0],
    [0.75, 1],
    [0, 1],
  ],
  pentagon: [
    [0.5, 0],
    [1, 0.38],
    [0.81, 1],
    [0.19, 1],
    [0, 0.38],
  ],
  rightTriangle: [
    [0, 0],
    [1, 1],
    [0, 1],
  ],
  trapezium: [
    [0.25, 0],
    [0.75, 0],
    [1, 1],
    [0, 1],
  ],
} satisfies Record<string, Vec[]>;

/** Every polygon's corners as fractions of its box, clockwise from the top,
 * as BlockSuite draws them. */
const BOX_CORNERS: Record<Polygonal, Vec[]> = {
  diamond: [
    [0.5, 0],
    [1, 0.5],
    [0.5, 1],
    [0, 0.5],
  ],
  rect: [
    [0, 0],
    [1, 0],
    [1, 1],
    [0, 1],
  ],
  triangle: [
    [0.5, 0],
    [1, 1],
    [0, 1],
  ],
  ...POLYGON_CORNERS,
};

/** A polygon's corners as its marks count them: from the bottom left, round
 * the way textbooks letter a figure (anticlockwise as the page shows it). */
function inMarkOrder(corners: Vec[]): Vec[] {
  const round = [...corners].reverse();
  let first = 0;
  for (const [i, [x, y]] of round.entries()) {
    const [fx, fy] = round[first];
    if (y > fy + 1e-9 || (Math.abs(y - fy) <= 1e-9 && x < fx)) first = i;
  }
  return [...round.slice(first), ...round.slice(0, first)];
}
const MARK_CORNERS = Object.fromEntries(
  Object.entries(BOX_CORNERS).map(([shape, corners]) => [
    shape,
    inMarkOrder(corners),
  ])
) as Record<Polygonal, Vec[]>;

/** How many corners a polygon has; a circle none. */
export const cornerCount = (shape: MarkedShape) =>
  shape === 'ellipse' ? 0 : MARK_CORNERS[shape].length;

/** The outline the marks stand on, in the shape's frame; the box it fills
 * in board pixels (`size`) and in the frame's units (`span`). */
export type Outline = { size: Vec; span: Vec } & (
  | { kind: 'circle'; r: number }
  | { corners: Vec[]; kind: 'polygon' }
);

/** What a shape's outline is drawn from. */
export type ShapeFrame = {
  shapeType: MarkedShape;
  strokeWidth: number;
  /** The shape's box size. */
  h: number;
  w: number;
};

/** The outline as BlockSuite draws it: inside the box by half the stroke. */
export function outlineOf({
  h,
  shapeType,
  strokeWidth,
  w,
}: ShapeFrame): Outline {
  const inset = Math.max(strokeWidth, 0);
  const size: Vec = [Math.max(1, w - inset), Math.max(1, h - inset)];
  const [width, height] = size;
  if (shapeType === 'ellipse') {
    const r = (width + height) / 4;
    return { kind: 'circle', r, size, span: [r * 2, r * 2] };
  }
  return {
    corners: MARK_CORNERS[shapeType].map(
      ([fx, fy]): Vec => [(fx - 0.5) * width, (0.5 - fy) * height]
    ),
    kind: 'polygon',
    size,
    span: size,
  };
}

/** Where a point sits: a circle's centre, or along the outline (degrees round
 * a circle from the right, anticlockwise; on a polygon the side's number from
 * its first corner plus the share of it, so a whole number is a corner). */
export type Place = 'centre' | number;

/** A number without float dust: to a millionth, which no drawing shows. */
const tidy = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
const DEGREE = Math.PI / 180;

/** Where a place is in the shape's frame; null where the outline has no such
 * place (a polygon has no centre, or not that many sides). */
export function placeAt(outline: Outline, at: Place): Vec | null {
  if (outline.kind === 'circle') {
    if (at === 'centre') return [0, 0];
    return [
      tidy(outline.r * Math.cos(at * DEGREE)),
      tidy(outline.r * Math.sin(at * DEGREE)),
    ];
  }
  const { corners } = outline;
  if (at === 'centre' || !(at >= 0 && at < corners.length)) return null;
  const side = Math.floor(at);
  const t = at - side;
  const [a, b] = [corners[side], corners[(side + 1) % corners.length]];
  return [tidy(a[0] + (b[0] - a[0]) * t), tidy(a[1] + (b[1] - a[1]) * t)];
}

/** The place on the outline nearest a point: round a circle, the angle it
 * lies at; on a polygon, the nearest point of its sides. */
export function nearestPlace(outline: Outline, [x, y]: Vec): number {
  if (outline.kind === 'circle') {
    const turn = Math.atan2(y, x) / DEGREE + (y < 0 ? 360 : 0);
    const at = tidy(turn);
    return at >= 360 ? 0 : at;
  }
  const { corners } = outline;
  let best = { d: Number.POSITIVE_INFINITY, s: 0 };
  for (const [i, a] of corners.entries()) {
    const b = corners[(i + 1) % corners.length];
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const length = dx * dx + dy * dy;
    const t = length
      ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / length))
      : 0;
    const d = Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y);
    if (d < best.d) best = { d, s: i + t };
  }
  const s = tidy(best.s);
  return s >= corners.length ? 0 : s;
}

/** The points every shape has before any is stored: a circle's centre and a
 * polygon's corners. Their ids are fixed, so two people keeping one keep one
 * entry. */
export function readyPlaces(shape: MarkedShape): { at: Place; id: string }[] {
  if (shape === 'ellipse') return [{ at: 'centre', id: `${shape}-o` }];
  return MARK_CORNERS[shape].map((_, i) => ({ at: i, id: `${shape}-${i}` }));
}

type GraphPoint = Extract<GraphElement, { type: 'point' }>;
type GraphText = Extract<GraphElement, { type: 'text' }>;
type Built = Extract<
  GraphElement,
  { type: 'angle' | 'arc' | 'sector' | 'segment' }
>;
/** A stored point: where it sits instead of its coordinates. */
export type ShapePoint = Omit<GraphPoint, 'coords'> & { at: Place };
/** A stored mark, with the shape type it was made on: it is drawn on that
 * type only, so a change of type keeps it for a change back (as a solid's
 * marks keep their kind, Epo 2026-12-05). A label's `coords` are shares of
 * the box, from its middle, y up. */
export type ShapeMark = (ShapePoint | GraphText | Built) & {
  shape: MarkedShape;
};

/** The most marks a shape holds on each type: a graph's own cap. */
export const SHAPE_MARKS_MAX = limits.QUESTION_GRAPH_ELEMENTS_MAX;
/** How far past its box a label may sit, in shares of the box. */
const TEXT_REACH = 2;

/** The tools a shape's editor offers, in one row (the mock's): Arc and
 * Sector on circles only. */
export const shapeTools = (shape: MarkedShape): Tool[] =>
  shape === 'ellipse'
    ? ['select', 'point', 'segment', 'arc', 'sector', 'angle', 'label', 'erase']
    : ['select', 'point', 'segment', 'angle', 'label', 'erase'];

/** The marks made on `shape` as graph elements on its outline; a point whose
 * place the outline has not is left out, and what stands on it with it. A
 * centre or corner is always there: one something stands on but not stored
 * (a peer's Undo took it while another built on it) comes as a hidden point,
 * so what stands on it still draws. */
export function marksToGraph(
  marks: readonly ShapeMark[],
  shape: MarkedShape,
  outline: Outline
): GraphElement[] {
  const [width, height] = outline.span;
  const out: GraphElement[] = [];
  const placed = new Set<string>();
  const ready = new Map(readyPlaces(shape).map(({ at, id }) => [id, at]));
  for (const mark of marks) {
    if (mark.shape !== shape) continue;
    if (mark.type === 'point') {
      const { at, shape: _, ...rest } = mark;
      const coords = placeAt(outline, at);
      if (!coords) continue;
      placed.add(mark.id);
      out.push({ ...rest, coords });
    } else if (mark.type === 'text') {
      const { shape: _, ...rest } = mark;
      out.push({
        ...rest,
        coords: [tidy(mark.coords[0] * width), tidy(mark.coords[1] * height)],
      });
    }
  }
  for (const mark of marks) {
    if (mark.shape !== shape || mark.type === 'point' || mark.type === 'text')
      continue;
    const { shape: _, ...rest } = mark;
    const ids =
      rest.type === 'arc' || rest.type === 'sector'
        ? [rest.center, ...rest.points]
        : rest.points;
    if (!ids.every((id) => placed.has(id) || ready.has(id))) continue;
    for (const id of ids) {
      const at = ready.get(id);
      const coords = at === undefined ? null : placeAt(outline, at);
      if (placed.has(id) || !coords) continue;
      placed.add(id);
      out.unshift({ coords, hidden: true, id, type: 'point' });
    }
    out.push(rest);
  }
  return out;
}

/** A graph element as stored on `shape`: a point at its place on the outline
 * (a ready-made one at its own), a label as shares of the box; null for a
 * kind a shape does not hold. */
export function markOfGraph(
  element: GraphElement,
  shape: MarkedShape,
  outline: Outline
): ShapeMark | null {
  if (element.type === 'point') {
    const { coords, ...rest } = element;
    const ready = readyPlaces(shape).find(({ id }) => id === element.id);
    return { ...rest, at: ready?.at ?? nearestPlace(outline, coords), shape };
  }
  if (element.type === 'text') {
    const [width, height] = outline.span;
    const share = (value: number, of: number) =>
      tidy(Math.max(-TEXT_REACH, Math.min(TEXT_REACH, value / of)));
    return {
      ...element,
      coords: [
        share(element.coords[0], width),
        share(element.coords[1], height),
      ],
      shape,
    };
  }
  if (
    element.type === 'segment' ||
    element.type === 'arc' ||
    element.type === 'sector' ||
    element.type === 'angle'
  )
    return { ...element, shape };
  return null;
}

type Fields = Record<string, unknown>;

/** A stored mark, as the board's rules take it: a type a shape holds, made on
 * a shape that takes marks, its point at a place that shape has and its label
 * near its box, the rest as every graph element is checked. */
export function isShapeMark(mark: Fields) {
  const { shape, ...rest } = mark;
  if (!isMarkedShape(shape)) return false;
  if (rest.type === 'point') {
    const { at, ...point } = rest;
    const corners = cornerCount(shape);
    const placed =
      at === 'centre'
        ? shape === 'ellipse'
        : typeof at === 'number' &&
          Number.isFinite(at) &&
          at >= 0 &&
          at < (shape === 'ellipse' ? 360 : corners);
    return (
      placed &&
      graphElementSchema.safeParse({ ...point, coords: [0, 0] }).success
    );
  }
  if (rest.type === 'text')
    return (
      graphElementSchema.safeParse(rest).success &&
      (rest.coords as Vec).every((share) => Math.abs(share) <= TEXT_REACH)
    );
  if (
    rest.type === 'segment' ||
    rest.type === 'angle' ||
    ((rest.type === 'arc' || rest.type === 'sector') && shape === 'ellipse')
  )
    return graphElementSchema.safeParse(rest).success;
  return false;
}
