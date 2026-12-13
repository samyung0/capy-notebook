import { expect, it } from 'vitest';
import {
  areaOf,
  canSection,
  crease,
  edgesOf,
  extrude,
  fold,
  fromPreset,
  hinges,
  locationOf,
  sheetOf,
  sitesOf,
  sliceSolid,
} from './construction';
import { DEFAULT_TURN } from './figure';
import { length3, sub } from './mesh';
import { snapVertex } from './snapSurface';
import type { Surface } from './surface';

function requireShape(s: Surface | null | undefined) {
  if (!s) throw new Error('Expected a valid solid');
  return s;
}
const base = requireShape(
  sheetOf([
    [-3, -2],
    [3, -2],
    [3, 2],
    [-3, 2],
  ])
);
const box = requireShape(extrude(base, 0, 'prism', 4));
it('raises a sheet or the top of a prism without leaving an internal divider', () => {
  expect(areaOf(base, base.faces[0])).toBe(24);
  expect(canSection(box)).toBe(true);
  const roof = requireShape(extrude(box, 1, 'pyramid', 2));
  expect(roof.vertices.at(-1)).toEqual([0, 6, 0]);
  expect(roof.faces).toHaveLength(9);
  expect(canSection(roof)).toBe(true);
  expect(hinges(roof)).toEqual([]);
  expect(fromPreset([{ a: 4, id: 'a', kind: 'cube' }])?.faces).toHaveLength(6);
  expect(extrude(box, 1, 'prism', 18)).toBeNull();
});
it('folds around two edge midpoints, measuring from flat and preserving both panels', () => {
  const points = sitesOf(base);
  const flat = requireShape(crease(base, [points[4], points[6]]));
  const hinge = hinges(flat)[0];
  const next = requireShape(fold(flat, hinge, 90));
  expect(hinges(next)[0].angle).toBeCloseTo(90);
  expect(next.faces.map((f) => areaOf(next, f))).toEqual([12, 12]);
  for (const [a, b] of edgesOf(flat))
    expect(length3(sub(next.vertices[a], next.vertices[b]))).toBeCloseTo(
      length3(sub(flat.vertices[a], flat.vertices[b]))
    );
  const back = requireShape(fold(next, hinges(next)[0], 0));
  for (const [i, p] of back.vertices.entries())
    expect(length3(sub(p, flat.vertices[i]))).toBeCloseTo(0);
});
it('cuts the three edges at one corner and closes both halves', () => {
  const points = sitesOf(box).filter(
    (p) => p.a !== p.b && (p.a === 0 || p.b === 0)
  );
  const cut = sliceSolid(box, points);
  const large = requireShape(cut?.positive),
    small = requireShape(cut?.negative);
  expect(
    [large.vertices.length, small.vertices.length].sort((a, b) => a - b)
  ).toEqual([4, 10]);
  expect(canSection(large) && canSection(small)).toBe(true);
  expect(cut?.section.vertices).toHaveLength(3);
  for (const point of points)
    expect(cut?.section.vertices).toContainEqual(locationOf(box, point));
  expect(sliceSolid(box, sitesOf(box).slice(0, 3))).toBeNull();
});
it('cuts through existing corners without duplicating them', () => {
  const sites = sitesOf(box);
  const cut = sliceSolid(box, [sites[0], sites[2], sites[4]]);
  expect(cut?.section.vertices).toHaveLength(4);
  expect(cut?.positive?.vertices).toHaveLength(6);
  expect(cut?.negative?.vertices).toHaveLength(6);
});
it('guides a vertex into alignment at nearby projected distances', () => {
  const snap = snapVertex(base, 0, [0.05, 0, -0.7], DEFAULT_TURN, 45);
  expect(snap?.shape.vertices[0][0]).toBe(-3);
  expect(snap?.guide.kind).toBe('vertex');
  expect(base.vertices[0]).toEqual([-3, 0, 2]);
});
it('builds an L prism from two convex panels, with no interior walls', () => {
  const l = requireShape(
    sheetOf([
      [0, 0],
      [6, 0],
      [6, 2],
      [2, 2],
      [2, 5],
      [0, 5],
    ])
  );
  expect(l.faces.length).toBe(2);
  expect(l.faces.reduce((total, f) => total + areaOf(l, f), 0)).toBe(18);
  const prism = requireShape(extrude(l, 0, 'prism', 3, true));
  expect(prism.vertices).toHaveLength(12);
  expect(prism.faces).toHaveLength(10);
  expect(canSection(prism)).toBe(false);
  expect(
    sheetOf([
      [0, 0],
      [3, 4],
      [4, 0],
      [0, 5],
    ])
  ).toBeNull();
});

it('snaps to the middle of the far side and to oblique parallels or right angles', () => {
  const snap = snapVertex(base, 0, [2.94, 0, -0.41], DEFAULT_TURN, 45);
  expect(snap?.guide.kind).toBe('midpoint');
  expect(snap?.shape.vertices[0][0]).toBe(0);
  const slanted = requireShape(
    sheetOf([
      [0, 0],
      [4, 1],
      [3, 5],
      [-1, 3],
    ])
  );
  const right = snapVertex(slanted, 0, [0.8, 0, -0.21], DEFAULT_TURN, 44);
  expect(right?.guide.kind).toBe('perpendicular');
  const skew = requireShape(
    sheetOf([
      [0, 0],
      [4, 1],
      [5, 5],
      [1, 4],
    ])
  );
  expect(
    snapVertex(skew, 0, [0.8, 0, -0.21], DEFAULT_TURN, 44)?.guide.kind
  ).toBe('parallel');
});
