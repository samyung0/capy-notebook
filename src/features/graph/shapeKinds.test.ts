import { describe, expect, it } from 'vitest';
import type { Vec } from './model';
import { cornersOnSide } from './shapeKinds';

/** To a millionth, so -0 and float dust compare equal. */
const rounded = (corners: Vec[]) =>
  corners.map(([x, y]) => [
    Math.round(x * 1e6) / 1e6 || 0,
    Math.round(y * 1e6) / 1e6 || 0,
  ]);

describe('a Shapes polygon on a side (Epo 2026-12-06, K1)', () => {
  it("stands on the side's right as the page shows it", () => {
    expect(
      rounded(cornersOnSide({ kind: 'rect', sides: 5 }, [0, 0], [2, 0]))
    ).toEqual([
      [0, 0],
      [2, 0],
      [2, -2],
      [0, -2],
    ]);
    // Pressed the other way, it flips.
    expect(
      rounded(cornersOnSide({ kind: 'triangle', sides: 5 }, [2, 0], [0, 0]))
    ).toEqual([
      [2, 0],
      [0, 0],
      [1, 2],
    ]);
  });

  it('builds a regular polygon exactly, turned with the side', () => {
    const corners = cornersOnSide(
      { kind: 'regular', sides: 6 },
      [0, 0],
      [0, 1]
    );
    expect(corners).toHaveLength(6);
    for (const [i, [x, y]] of corners.entries()) {
      const [nx, ny] = corners[(i + 1) % 6];
      expect(Math.hypot(nx - x, ny - y)).toBeCloseTo(1);
    }
    // Up the side from (0, 0), the hexagon lies to the right.
    expect(corners[2][0]).toBeGreaterThan(0);
  });
});
