import { expect, it } from 'vitest';
import { add, dot, length3, solidOf, sub, type Vec3 } from './mesh';
import { polygonMeasures, roundMeasures } from './sectionMeasure';

const cut = { bearing: 0, part: 0, t: 0.5, tilt: 0 };

it('measures the circular section and base-to-cut slant on a cone and widening frustum', () => {
  const cone = solidOf([{ h: 8, id: 'c', kind: 'cone', r: 6 }]);
  const half = roundMeasures(cone, cut);
  expect(half.radius?.value).toBe(3);
  expect(half.diameter?.value).toBe(6);
  expect(half.area?.value).toBeCloseTo(9 * Math.PI, 10);
  expect(half.distance?.value).toBe(4);
  expect(half.slant).toMatchObject({
    line: [
      [6, -4, 0],
      [3, 0, 0],
    ],
    value: 5,
  });
  const frustum = solidOf([{ h: 4, id: 'f', kind: 'frustum', r: 2, t: 5 }]);
  const top = roundMeasures(frustum, { ...cut, t: 0.75 });
  expect(top.radius?.value).toBeCloseTo(4.25);
  expect(top.slant?.value).toBeCloseTo(3.75);
});

it('uses the true ellipse, rectangle or clipped area on a cylinder, independent of bearing', () => {
  const cylinder = solidOf([{ h: 8, id: 'c', kind: 'cylinder', r: 3 }]);
  const tilted = roundMeasures(cylinder, { ...cut, bearing: -37, tilt: 30 });
  expect(tilted.area?.value).toBeCloseTo(
    (9 * Math.PI) / Math.cos(Math.PI / 6),
    8
  );
  expect(tilted.radius).toBeUndefined();
  const distance = tilted.distance;
  if (!distance?.line) throw new Error('missing perpendicular');
  const [a, b] = distance.line;
  expect(length3(sub(b, a))).toBeCloseTo(4 * Math.cos(Math.PI / 6) + 1.5, 8);
  expect(dot(sub(b, a), distance.normal)).toBeCloseTo(distance.value, 8);
  const rectangle = roundMeasures(cylinder, { ...cut, t: 1 / 3, tilt: 90 });
  expect(rectangle.area?.value).toBeCloseTo(16 * Math.sqrt(8), 8);
  // 45° through the top centre leaves precisely half an ellipse.
  const clipped = roundMeasures(cylinder, { ...cut, t: 11 / 14, tilt: 45 });
  expect(clipped.area?.value).toBeCloseTo((9 * Math.PI) / Math.sqrt(2), 8);
});

it('measures full circles at any tilt and the clipped area on a stacked dome', () => {
  const sphere = solidOf([{ id: 's', kind: 'sphere', r: 5 }]);
  const circle = roundMeasures(sphere, {
    ...cut,
    bearing: 120,
    t: 0.8,
    tilt: 65,
  });
  expect(circle.radius?.value).toBeCloseTo(4, 10);
  expect(circle.area?.value).toBeCloseTo(16 * Math.PI, 10);
  const stack = solidOf([
    { h: 4, id: 'c', kind: 'cylinder', r: 5 },
    { id: 'd', kind: 'hemisphere' },
  ]);
  const dome = roundMeasures(stack, { ...cut, part: 1, tilt: 90 });
  expect(dome.area?.value).toBeCloseTo(12.5 * Math.PI, 8);
  expect(dome.diameter).toBeUndefined();
  // Tilt 30°, the section lies just above the base all the way around.
  const above = roundMeasures(stack, { ...cut, part: 1, t: 0.8, tilt: 30 });
  expect(above.radius?.value).toBeCloseTo(5 * Math.sqrt(1 - 0.7 ** 2), 9);
});

it('measures true polygon area and projects onto a parallel base for either winding', () => {
  const points: Vec3[] = [
    [0, 0, 0],
    [3, 4, 0],
    [3, 4, 2],
    [0, 0, 2],
  ];
  const base = points.map((p) => add(p, [4, -3, 0]));
  for (const loop of [points, points.slice().reverse()]) {
    const readings = polygonMeasures(loop, base);
    expect(readings.area?.value).toBeCloseTo(10);
    expect(readings.distance?.value).toBeCloseTo(5);
    expect(readings.distance?.line).toEqual([
      [5.5, expect.closeTo(-1, 9), 1],
      [1.5, 2, 1],
    ]);
  }
  expect(
    polygonMeasures(points, [
      [0, 0, 0],
      [0, 0, 1],
      [1, 0, 1],
    ]).distance
  ).toBeUndefined();
});
