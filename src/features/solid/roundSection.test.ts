import { expect, it } from 'vitest';
import type { SolidBase } from './form';
import { solidOf } from './mesh';
import { roundSection, sectionRange } from './roundSection';

it('clips the two branches of a tilted plane to the original sides and caps', () => {
  const shapes: SolidBase[] = [
    { h: 5, id: 'a', kind: 'cylinder', r: 3 },
    { h: 4, id: 'b', kind: 'frustum', r: 1, t: 3 },
    { h: 6, id: 'c', kind: 'cone', r: 2 },
  ];
  for (const shape of shapes) {
    const solid = solidOf([shape]);
    const side = solid.parts[0].side;
    if (!side) throw new Error('expected a side');
    const { y0, y1, r0, r1 } = side;
    for (const tilt of [0, 34, 75, 90]) {
      const range = sectionRange(solid, 0, tilt);
      if (!range) throw new Error('expected a plane span');
      const a = (tilt * Math.PI) / 180;
      const t = 0.36;
      const points = roundSection(solid, { bearing: 90, part: 0, t, tilt });
      expect(points.length).toBeGreaterThan(64);
      for (const [x, y, z] of points) {
        expect(z * Math.sin(a) + y * Math.cos(a)).toBeCloseTo(
          range.lo + t * range.span,
          9
        );
        expect(y).toBeGreaterThanOrEqual(y0 - 1e-9);
        expect(y).toBeLessThanOrEqual(y1 + 1e-9);
        expect(Math.hypot(x, z)).toBeCloseTo(
          r0 + ((r1 - r0) * (y - y0)) / (y1 - y0),
          7
        );
      }
    }
  }
});

it('cuts a sphere in a circle and a stacked hemisphere in a semicircle with a straight base', () => {
  const ball = solidOf([{ id: 's', kind: 'sphere', r: 5 }]);
  const ring = roundSection(ball, { bearing: 0, part: 0, t: 0.8, tilt: 0 });
  expect(ring).toHaveLength(128);
  for (const [x, y, z] of ring) {
    expect(y).toBeCloseTo(3);
    expect(Math.hypot(x, z)).toBeCloseTo(4);
  }
  const stack = solidOf([
    { h: 6, id: 'c', kind: 'cylinder', r: 2 },
    { id: 'd', kind: 'hemisphere' },
  ]);
  const base = stack.parts[0].side?.y1;
  if (base === undefined) throw new Error('expected a cylinder');
  const half = roundSection(stack, { bearing: 0, part: 1, t: 0.5, tilt: 90 });
  const chord = half.filter(([, y]) => Math.abs(y - base) < 1e-8);
  expect(chord).toHaveLength(2);
  expect(Math.abs(chord[1][2] - chord[0][2])).toBeCloseTo(4);
  expect(Math.max(...half.map(([, y]) => y))).toBeCloseTo(base + 2);
});
