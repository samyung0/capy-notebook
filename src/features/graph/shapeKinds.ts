/* The board's polygons as a figure's Shapes hold them (Epo 2026-12-06, F1,
 * K1, N1): their corners as fractions of the box, in the order a figure's
 * marks count them, and how one stands on a side pressed out from corner to
 * corner. */
import { BOARD_CATALOG } from '@/api/board.generated';
import type { Vec } from './model';

/** The board's polygon shape types, in the Shapes panel's order. */
export const BOARD_POLYGONS = [
  'rect',
  'diamond',
  'triangle',
  'rightTriangle',
  'parallelogram',
  'trapezium',
  'pentagon',
  'hexagon',
] as const;
export type BoardPolygon = (typeof BOARD_POLYGONS)[number];

/** What a Shapes press builds: a board polygon, or a regular one of `sides`. */
export type ShapePick = { kind: BoardPolygon | 'regular'; sides: number };
/** A regular polygon's sides (N1). */
export const SIDES = {
  max: BOARD_CATALOG.limits.SHAPE_CORNERS_MAX,
  min: BOARD_CATALOG.limits.SHAPE_CORNERS_MIN,
};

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

/** Every board polygon's corners as fractions of its box, clockwise from the
 * top, as BlockSuite draws them. */
const BOX_CORNERS: Record<BoardPolygon, Vec[]> = {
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

/** Corners as a figure's marks count them: from the bottom left, round the
 * way textbooks letter a figure (anticlockwise as the page shows it). */
export function inMarkOrder(corners: readonly Vec[]): Vec[] {
  const round = [...corners].reverse();
  let first = 0;
  for (const [i, [x, y]] of round.entries()) {
    const [fx, fy] = round[first];
    if (y > fy + 1e-9 || (Math.abs(y - fy) <= 1e-9 && x < fx)) first = i;
  }
  return [...round.slice(first), ...round.slice(0, first)];
}

/** Each board polygon's corners in mark order, as fractions of its box. */
export const MARK_CORNERS = Object.fromEntries(
  BOARD_POLYGONS.map((kind) => [kind, inMarkOrder(BOX_CORNERS[kind])])
) as Record<BoardPolygon, Vec[]>;

/** The corners of what a Shapes press builds on the side from `a` to `b`
 * (K1), `a` and `b` first: on the side's right as the page shows it, so
 * pressing from B to C round a figure lettered anticlockwise puts it outside.
 * A regular polygon is exact; a board polygon keeps its square box's
 * proportions, its bottom side on the pressed one. Plane coordinates, y up. */
export function cornersOnSide(pick: ShapePick, a: Vec, b: Vec): Vec[] {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  if (pick.kind === 'regular') {
    const n = Math.round(Math.min(SIDES.max, Math.max(SIDES.min, pick.sides)));
    const out: Vec[] = [a];
    let at = a;
    for (let i = 0; i < n - 1; i++) {
      // Each side turns clockwise by the outside angle.
      const turn = (-2 * Math.PI * i) / n;
      const [c, s] = [Math.cos(turn), Math.sin(turn)];
      at = [at[0] + dx * c - dy * s, at[1] + dx * s + dy * c];
      out.push(at);
    }
    return out;
  }
  // The box's corners with y running down already read clockwise in the
  // plane, so the template's inside is on its first side's right.
  const template = MARK_CORNERS[pick.kind];
  const [p0, p1] = template;
  const [ux, uy] = [p1[0] - p0[0], p1[1] - p0[1]];
  const length = ux * ux + uy * uy;
  // z ↦ a + (z − p0)·(b − a)/(p1 − p0), as complex numbers.
  const [kx, ky] = [(dx * ux + dy * uy) / length, (dy * ux - dx * uy) / length];
  return template.map(([x, y], i): Vec => {
    if (i === 0) return a;
    if (i === 1) return b;
    const [zx, zy] = [x - p0[0], y - p0[1]];
    return [a[0] + zx * kx - zy * ky, a[1] + zx * ky + zy * kx];
  });
}
