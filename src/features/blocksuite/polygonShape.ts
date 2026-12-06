/* A Shapes polygon with its own corners (Epo 2026-12-06, N1 and F1): BlockSuite's
 * `polygon` shape type (vendored local change 87), its `corners` stored as shares
 * of its box in the marks' corner order, from the bottom-left-most corner,
 * anticlockwise as the page shows it (`inMarkOrder` in graph/shapeKinds.ts), so a
 * corner keeps its index when one is dragged. */
import { BOARD_CATALOG } from '@/api/board.generated';

type Corner = [number, number];

/** How many corners a polygon has, and the sides a regular one takes. */
export const POLYGON_CORNERS_MIN = BOARD_CATALOG.limits.SHAPE_CORNERS_MIN;
export const POLYGON_CORNERS_MAX = BOARD_CATALOG.limits.SHAPE_CORNERS_MAX;

/** A number without float dust: to a millionth, which no drawing shows. */
const tidy = (value: number) => Math.round(value * 1e6) / 1e6 || 0;

/** The height a regular polygon is placed at with a click, as the Shapes
 * panel's other polygons are (100 high, as wide as they stand). */
const PLACED_HEIGHT = 100;

/**
 * A regular polygon of `sides` standing on a flat bottom side, fitted to its
 * box: its corners in mark order (the bottom side's left end first) and the
 * size a click places it at, as wide as it stands at 100 high.
 */
export function regularPolygon(sides: number): {
  corners: Corner[];
  size: Corner;
} {
  if (
    !Number.isInteger(sides) ||
    sides < POLYGON_CORNERS_MIN ||
    sides > POLYGON_CORNERS_MAX
  )
    throw new RangeError(`A regular polygon has no ${sides} sides`);
  const step = (2 * Math.PI) / sides;
  // Round anticlockwise from the bottom side's left end, y down as the page.
  const round: Corner[] = Array.from({ length: sides }, (_, i) => {
    const turn = -Math.PI / 2 - step / 2 + i * step;
    return [Math.cos(turn), -Math.sin(turn)];
  });
  const xs = round.map(([x]) => x);
  const ys = round.map(([, y]) => y);
  const [left, top] = [Math.min(...xs), Math.min(...ys)];
  const [width, height] = [Math.max(...xs) - left, Math.max(...ys) - top];
  return {
    corners: round.map(([x, y]) => [
      tidy((x - left) / width),
      tidy((y - top) / height),
    ]),
    size: [Math.round((PLACED_HEIGHT * width) / height), PLACED_HEIGHT],
  };
}

/** A polygon's stored corners, as the board's rules take them: 3 to 12, each
 * a pair of shares of its box. */
export function isPolygonCorners(value: unknown): value is Corner[] {
  return (
    Array.isArray(value) &&
    value.length >= POLYGON_CORNERS_MIN &&
    value.length <= POLYGON_CORNERS_MAX &&
    value.every(
      (corner) =>
        Array.isArray(corner) &&
        corner.length === 2 &&
        corner.every(
          (share) =>
            typeof share === 'number' &&
            Number.isFinite(share) &&
            share >= 0 &&
            share <= 1
        )
    )
  );
}
