/* A canvas shape's figure (Epo 2026-12-06, N1, F1): the plane's geometry
 * marks with its bars and limits, stored on the shape and drawn over it. A
 * point on the outline is stored by where it sits on it (an angle round a
 * circle, a share of a polygon's side), at a circle's centre or on a corner,
 * so it follows the outline as the shape is resized; any other point, and a
 * label, as shares of the shape's box, and a circle's radius as a share of
 * its mean side (on a polygon whose corner was dragged, of the box they were
 * made on: `MarksFrame`). The editor sees them as graph elements in the shape's own
 * frame: its middle at (0, 0), y up, inside the stroke's middle as BlockSuite
 * draws it, the outline a hidden element that catches points as a side or
 * circle does. A polygon's unit is a board pixel; a circle is a round one as
 * wide as the box's mean side, stretched with the box where it is drawn, so
 * its arcs and sectors keep to its outline however it is resized. */
import * as limits from '@/api/limits.generated';
import type { GraphElement, Vec } from '@/features/graph/model';
import {
  BOARD_POLYGONS,
  type BoardPolygon,
  MARK_CORNERS,
} from '@/features/graph/shapeKinds';
import type { Tool } from '@/features/graph/tools';
import { graphElementSchema } from '@/features/questions/validation';
import { POLYGON_CORNERS_MAX } from './polygonShape';

/** The shapes that take marks: a circle, the board's polygons and a
 * polygon of its own corners (Epo 2026-12-06, F1). */
export const MARKED_SHAPES = ['ellipse', ...BOARD_POLYGONS, 'polygon'] as const;
export type MarkedShape = (typeof MARKED_SHAPES)[number];

export const isMarkedShape = (value: unknown): value is MarkedShape =>
  (MARKED_SHAPES as readonly unknown[]).includes(value);

/** Whether a value is one of the board's polygon shape types. */
export const isBoardPolygon = (value: unknown): value is BoardPolygon =>
  (BOARD_POLYGONS as readonly unknown[]).includes(value);

/** The type a shape's marks are made on, tagged and named by: its own, or
 * for a `polygon` the board polygon it was made from by a dragged corner
 * (`from`, F1), whose marks it keeps making and drawing on its own corners,
 * by index, so no mark is renamed and a peer's made on the old type still
 * shows. Only while the corners number the old type's, so a writer that set
 * other corners never has the editor write a mark the rules refuse. */
export const markTypeOf = ({
  corners,
  from,
  shapeType,
}: {
  corners?: readonly unknown[];
  from?: unknown;
  shapeType: MarkedShape;
}): MarkedShape =>
  shapeType === 'polygon' &&
  isBoardPolygon(from) &&
  corners?.length === MARK_CORNERS[from].length
    ? from
    : shapeType;

/** Whether a shape takes marks: a rounded rectangle's corners are curves, so
 * it has none to stand on. */
export const takesMarks = (shape: { radius: number; shapeType: string }) =>
  isMarkedShape(shape.shapeType) &&
  !(shape.shapeType === 'rect' && shape.radius > 0);

/** A shape's corners in mark order, as fractions of its box: a board
 * polygon's own, a `polygon`'s stored ones; a circle none. */
export const markCorners = (
  shapeType: MarkedShape,
  corners?: readonly Vec[]
): readonly Vec[] =>
  shapeType === 'ellipse'
    ? []
    : shapeType === 'polygon'
      ? (corners ?? [])
      : MARK_CORNERS[shapeType];

/** The outline the marks stand on, in the shape's frame; the box it fills
 * in board pixels (`size`) and in the frame's units (`span`); the box the
 * marks' places, labels and circles are shares of, in the frame's units
 * (`base`): the shape's own, or a dragged polygon's `marksFrame`. */
export type Outline = {
  base: { middle: Vec; span: Vec };
  size: Vec;
  span: Vec;
} & ({ kind: 'circle'; r: number } | { corners: Vec[]; kind: 'polygon' });

/** The box a dragged polygon's marks are shared on (vendored local change
 * 87, F1): `[middle x, middle y, width, height]` as shares of the shape's
 * box, from its middle, y up. A drag writes it instead of rewriting each
 * mark, so a peer's edit of a mark keeps and a peer's late mark lands where
 * it was made. */
export type MarksFrame = [number, number, number, number];
/** How far past the shape's box the editor places a point or label, in
 * boxes from its middle. */
export const PLACE_REACH = 2;
/** The sides a marks frame may have, as shares of the shape's box: the
 * polygon grown to four times the box its marks were made on, or dragged to
 * a quarter of it. Its middle is within `PLACE_REACH` of the box's. */
const FRAME_SIDE_MIN = 1 / 4;
const FRAME_SIDE_MAX = 4;
/** How far a stored point or label may sit from its box's middle, in shares
 * of it: one placed `PLACE_REACH` past the shape, on the smallest frame with
 * its middle furthest off. A shape's marks then reach at most 2 + 16 × 4 =
 * 66 boxes from its middle; one the editor places, `PLACE_REACH`. */
const SHARE_MAX = (PLACE_REACH * 2) / FRAME_SIDE_MIN;

/** Whether a value is a marks frame within its bounds. */
export const isMarksFrame = (value: unknown): value is MarksFrame =>
  Array.isArray(value) &&
  value.length === 4 &&
  value.every((each) => typeof each === 'number' && Number.isFinite(each)) &&
  Math.abs(value[0]) <= PLACE_REACH &&
  Math.abs(value[1]) <= PLACE_REACH &&
  value[2] >= FRAME_SIDE_MIN &&
  value[2] <= FRAME_SIDE_MAX &&
  value[3] >= FRAME_SIDE_MIN &&
  value[3] <= FRAME_SIDE_MAX;

/** What a shape's outline is drawn from: a `polygon`'s own corners are
 * fractions of its box in mark order and its marks may be shared on a frame
 * of their own (vendored local change 88). */
export type ShapeFrame = {
  corners?: readonly Vec[];
  marksFrame?: Readonly<MarksFrame>;
  shapeType: MarkedShape;
  strokeWidth: number;
  /** The shape's box size. */
  h: number;
  w: number;
};

/** The outline as BlockSuite draws it: inside the box by half the stroke. */
export function outlineOf({
  corners,
  h,
  marksFrame,
  shapeType,
  strokeWidth,
  w,
}: ShapeFrame): Outline {
  const inset = Math.max(strokeWidth, 0);
  const size: Vec = [Math.max(1, w - inset), Math.max(1, h - inset)];
  const [width, height] = size;
  if (shapeType === 'ellipse') {
    const r = (width + height) / 4;
    const span: Vec = [r * 2, r * 2];
    return { base: { middle: [0, 0], span }, kind: 'circle', r, size, span };
  }
  const [x, y, fw, fh] =
    shapeType === 'polygon' && marksFrame ? marksFrame : [0, 0, 1, 1];
  return {
    base: { middle: [x * width, y * height], span: [fw * width, fh * height] },
    corners: markCorners(shapeType, corners).map(
      ([fx, fy]): Vec => [(fx - 0.5) * width, (0.5 - fy) * height]
    ),
    kind: 'polygon',
    size,
    span: size,
  };
}

/** Where a point sits: a circle's centre; along the outline (degrees round a
 * circle from the right, anticlockwise; on a polygon the side's number from
 * its first corner plus the share of it, so a whole number is a corner); or
 * anywhere, as shares of the marks' box from its middle, y up (F1). */
export type Place = 'centre' | number | Vec;

/** A number without float dust: to a millionth, which no drawing shows. */
const tidy = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
const DEGREE = Math.PI / 180;
/** A circle's radius is kept as a share of the box's mean side. */
const meanSide = ([width, height]: Vec) => (width + height) / 2;
/** Shares of the marks' box (`Outline.base`) as a place in the frame. */
const fromShares = (
  { base: { middle, span } }: Outline,
  [sx, sy]: Vec
): Vec => [tidy(middle[0] + sx * span[0]), tidy(middle[1] + sy * span[1])];
/** A place in the frame, held within `PLACE_REACH` of the shape's box, as
 * shares of the marks' box. */
const toShares = (
  { base: { middle, span }, span: [width, height] }: Outline,
  [x, y]: Vec
): Vec => {
  const near = (value: number, side: number) =>
    Math.max(-PLACE_REACH * side, Math.min(PLACE_REACH * side, value));
  return [
    tidy((near(x, width) - middle[0]) / span[0]),
    tidy((near(y, height) - middle[1]) / span[1]),
  ];
};

/** Where a place is in the shape's frame; null where the outline has no such
 * place (a polygon has no centre, or not that many sides). */
export function placeAt(outline: Outline, at: Place): Vec | null {
  if (Array.isArray(at)) return fromShares(outline, at);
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

/** The points every shape has before any is stored: a circle's centre and a
 * polygon's corners. Their ids are fixed, so two people keeping one keep one
 * entry. */
export function readyPlaces(
  shape: MarkedShape,
  corners: number
): { at: Place; id: string }[] {
  if (shape === 'ellipse') return [{ at: 'centre', id: `${shape}-o` }];
  return Array.from({ length: corners }, (_, i) => ({
    at: i,
    id: `${shape}-${i}`,
  }));
}

/** The id of the outline as the editor sees it: a hidden circle round the
 * centre, or a hidden polygon on the corners, that points catch on. */
export const outlineId = (shape: MarkedShape) => `${shape}-outline`;

/** The outline as a hidden element on the ready points (`readyPlaces`). */
export function outlineElement(
  shape: MarkedShape,
  outline: Outline
): GraphElement {
  return outline.kind === 'circle'
    ? {
        center: `${shape}-o`,
        hidden: true,
        id: outlineId(shape),
        radius: outline.r,
        type: 'circle',
      }
    : {
        hidden: true,
        id: outlineId(shape),
        points: readyPlaces(shape, outline.corners.length).map(({ id }) => id),
        type: 'polygon',
      };
}

/** A place along the outline kept within it: degrees within 0…360, a
 * polygon's side number within its sides. */
function along(outline: Outline, t: number) {
  const whole = outline.kind === 'circle' ? 360 : outline.corners.length;
  const at = tidy(((t % whole) + whole) % whole);
  return at >= whole ? 0 : at;
}

type GraphPoint = Extract<GraphElement, { type: 'point' }>;
type GraphText = Extract<GraphElement, { type: 'text' }>;
type Built = Extract<
  GraphElement,
  {
    type:
      | 'angle'
      | 'arc'
      | 'circle'
      | 'line'
      | 'polygon'
      | 'sector'
      | 'segment';
  }
>;
/** A stored point: where it sits instead of its coordinates. */
export type ShapePoint = Omit<GraphPoint, 'coords'> & { at: Place };
/** A stored mark, with the shape type it was made on: it is drawn on that
 * type only, so a change of type keeps it for a change back (as a solid's
 * marks keep their kind, Epo 2026-12-05). A label's `coords` are shares of
 * the marks' box, from its middle, y up; a circle's `radius` a share of its
 * mean side. */
export type ShapeMark = (ShapePoint | GraphText | Built) & {
  shape: MarkedShape;
};

/** The most marks a shape holds on each type: a graph's own cap. */
export const SHAPE_MARKS_MAX = limits.QUESTION_GRAPH_ELEMENTS_MAX;

/** The tools a shape's figure offers (F1, board 10): the plane's geometry
 * row, with Shapes holding the board's polygons, a regular polygon and
 * Polygon. No Line or Vector: a shape stores no polyline. */
export const SHAPE_TOOLS: readonly Tool[] = [
  'select',
  'point',
  'segment',
  'shape',
  'polygon',
  'circle',
  'arc',
  'sector',
  'angle',
  'label',
  'erase',
];

/** The ids a built mark stands on. */
const standsOn = (mark: Built) =>
  mark.type === 'arc' || mark.type === 'sector'
    ? [mark.center, ...mark.points]
    : mark.type === 'circle'
      ? [mark.center]
      : mark.points;

/** The marks made on `shape` as graph elements on its outline; a point whose
 * place the outline has not is left out, and what stands on it with it. A
 * point on the outline holds a rule on it, so it slides along it. A centre
 * or corner is always there: one something stands on but not stored (a
 * peer's Undo took it while another built on it) comes as a hidden point, so
 * what stands on it still draws. */
export function marksToGraph(
  marks: readonly ShapeMark[],
  shape: MarkedShape,
  outline: Outline
): GraphElement[] {
  const out: GraphElement[] = [];
  const placed = new Set<string>();
  const corners = outline.kind === 'polygon' ? outline.corners.length : 0;
  const ready = new Map(
    readyPlaces(shape, corners).map(({ at, id }) => [id, at])
  );
  for (const mark of marks) {
    if (mark.shape !== shape) continue;
    if (mark.type === 'point') {
      const { at, shape: _, ...rest } = mark;
      const coords = placeAt(outline, at);
      if (!coords) continue;
      placed.add(mark.id);
      const on =
        typeof at === 'number' && !ready.has(mark.id)
          ? { rule: { kind: 'on', of: outlineId(shape), t: at } as const }
          : {};
      out.push({ ...rest, coords, ...on });
    } else if (mark.type === 'text') {
      const { shape: _, ...rest } = mark;
      out.push({ ...rest, coords: fromShares(outline, mark.coords) });
    }
  }
  for (const mark of marks) {
    if (mark.shape !== shape || mark.type === 'point' || mark.type === 'text')
      continue;
    const { shape: _, ...rest } = mark;
    const ids = standsOn(rest);
    if (!ids.every((id) => placed.has(id) || ready.has(id))) continue;
    for (const id of ids) {
      const at = ready.get(id);
      const coords = at === undefined ? null : placeAt(outline, at);
      if (placed.has(id) || !coords) continue;
      placed.add(id);
      out.unshift({ coords, hidden: true, id, type: 'point' });
    }
    out.push(
      rest.type === 'circle'
        ? { ...rest, radius: tidy(rest.radius * meanSide(outline.base.span)) }
        : rest
    );
  }
  return out;
}

/** The box the marks reach in the shape's frame units, `[left, bottom,
 * right, top]`: points, circles (an arc or sector by its circle), labels by
 * their point; null with none shown. */
export function marksBox(elements: readonly GraphElement[], [kx, ky]: Vec) {
  const at = new Map<string, Vec>();
  for (const element of elements)
    if (element.type === 'point') at.set(element.id, element.coords);
  let box: [number, number, number, number] | null = null;
  const take = ([x, y]: Vec, r = 0) => {
    box = box
      ? [
          Math.min(box[0], x - r),
          Math.min(box[1], y - r),
          Math.max(box[2], x + r),
          Math.max(box[3], y + r),
        ]
      : [x - r, y - r, x + r, y + r];
  };
  for (const element of elements) {
    if (element.hidden) continue;
    if ('labelOffset' in element && element.labelOffset && kx && ky) {
      // Offsets are in drawn pixels. The shape's Y axis points up.
      const [dx, dy] = element.labelOffset;
      const anchor = (p: Vec) => take([p[0] + dx / kx, p[1] - dy / ky]);
      if (element.type === 'point') {
        if (element.name) anchor(element.coords);
      } else if (element.label || element.measure) {
        const [a, b] = element.points.map((id) => at.get(id));
        if (element.type === 'angle') {
          if (b) anchor(b);
        } else if (a && b) anchor([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
      }
    }
    if (element.type === 'point' || element.type === 'text')
      take(element.coords);
    else if (element.type === 'circle') {
      const c = at.get(element.center);
      if (c) take(c, element.radius);
    } else if (element.type === 'arc' || element.type === 'sector') {
      const [c, from] = [at.get(element.center), at.get(element.points[0])];
      if (c && from) take(c, Math.hypot(from[0] - c[0], from[1] - c[1]));
    }
  }
  return box as [number, number, number, number] | null;
}

/** A graph element as stored on `shape`: a point at its place on the
 * outline (a ready-made one at its own, one caught on the outline where it
 * caught), any other as shares of the marks' box with what keeps it there; a
 * label as shares of it; null for a kind a shape does not hold. */
export function markOfGraph(
  element: GraphElement,
  shape: MarkedShape,
  outline: Outline
): ShapeMark | null {
  if (element.type === 'point') {
    const { coords, rule, ...rest } = element;
    const corners = outline.kind === 'polygon' ? outline.corners.length : 0;
    const ready = readyPlaces(shape, corners).find(
      ({ id }) => id === element.id
    );
    if (ready) return { ...rest, at: ready.at, shape };
    if (rule?.kind === 'on' && rule.of === outlineId(shape))
      return { ...rest, at: along(outline, rule.t), shape };
    return {
      ...rest,
      at: toShares(outline, coords),
      ...(rule && { rule }),
      shape,
    };
  }
  if (element.type === 'text')
    return {
      ...element,
      coords: toShares(outline, element.coords),
      shape,
    };
  if (element.type === 'circle')
    return {
      ...element,
      radius: tidy(element.radius / meanSide(outline.base.span)),
      shape,
    };
  if (
    element.type === 'segment' ||
    element.type === 'line' ||
    element.type === 'polygon' ||
    element.type === 'arc' ||
    element.type === 'sector' ||
    element.type === 'angle'
  )
    return { ...element, shape };
  return null;
}

type Fields = Record<string, unknown>;

/** A stored mark, as the board's rules take it: a type a shape holds, made on
 * a shape that takes marks, its point at a place that shape can have and its
 * point or label within `SHARE_MAX` of its box, the rest as every graph
 * element is checked.
 * A `polygon` mark may stand on any corner a polygon can have: a merge can
 * leave one past the shape's own corners, and it is then not drawn rather
 * than refusing the whole shape. */
export function isShapeMark(mark: Fields) {
  const { shape, ...rest } = mark;
  if (!isMarkedShape(shape)) return false;
  if (rest.type === 'point') {
    const { at, ...point } = rest;
    const sides =
      shape === 'ellipse'
        ? 360
        : shape === 'polygon'
          ? POLYGON_CORNERS_MAX
          : MARK_CORNERS[shape].length;
    const placed =
      at === 'centre'
        ? shape === 'ellipse'
        : typeof at === 'number'
          ? Number.isFinite(at) && at >= 0 && at < sides
          : Array.isArray(at) &&
            at.length === 2 &&
            at.every(
              (value) =>
                typeof value === 'number' &&
                Number.isFinite(value) &&
                Math.abs(value) <= SHARE_MAX
            );
    return (
      placed &&
      graphElementSchema.safeParse({ ...point, coords: [0, 0] }).success
    );
  }
  if (rest.type === 'text')
    return (
      graphElementSchema.safeParse(rest).success &&
      (rest.coords as Vec).every((value) => Math.abs(value) <= SHARE_MAX)
    );
  if (
    rest.type === 'segment' ||
    rest.type === 'line' ||
    rest.type === 'polygon' ||
    rest.type === 'circle' ||
    rest.type === 'angle' ||
    rest.type === 'arc' ||
    rest.type === 'sector'
  )
    return graphElementSchema.safeParse(rest).success;
  return false;
}
