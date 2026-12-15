import { expect, it } from 'vitest';
import {
  areaOf,
  canSection,
  crease,
  cutSources,
  edgesOf,
  extrude,
  fold,
  fromPreset,
  hinges,
  locationOf,
  parallelDepth,
  sheetOf,
  sitesOf,
  sliceParallel,
  sliceSolid,
} from './construction';
import { DEFAULT_TURN } from './figure';
import { cross, dot, length3, mean, pointOf, solidOf, sub, unit } from './mesh';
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
it('offsets the apex relative to the first edge, even on the underside', () => {
  const result = requireShape(
    extrude(box, 0, 'pyramid', 3, false, {
      footprint: 100,
      position: [0, 0],
      shift: [1, 0.5],
    })
  );
  expect(result.vertices.at(-1)).toEqual([1, -3, -0.5]);
  expect(result.faces).toHaveLength(9);
});
it('moves every top corner together on an oblique drawn prism', () => {
  const result = requireShape(
    extrude(base, 0, 'prism', 4, true, {
      footprint: 100,
      position: [0, 0],
      shift: [1, -2],
    })
  );
  for (const [i, v] of base.vertices.entries())
    expect(sub(result.vertices[i + 4], v)).toEqual([1, 4, 2]);
  expect(canSection(result)).toBe(true);
});
it('joins a shifted smaller base with closed panels and no internal wall', () => {
  const next = requireShape(
    extrude(box, 1, 'prism', 2, false, {
      footprint: 50,
      position: [0.5, 0],
      shift: [1, 0.5],
    })
  );
  expect(next.vertices).toHaveLength(16);
  expect(next.vertices[8]).toEqual([-1, 4, 1]);
  expect(next.vertices[12]).toEqual([0, 6, 0.5]);
  expect(next.faces).toHaveLength(14);
  expect(next.faces.reduce((n, f) => n + f.length, 0)).toBe(
    edgesOf(next).length * 2
  );
  expect(
    extrude(box, 1, 'pyramid', 2, false, {
      footprint: 50,
      position: [1.6, 0],
      shift: [0, 0],
    })
  ).toBeNull();
});
it('keeps the requested perpendicular height on a sloping triangular face', () => {
  const pyramid = requireShape(
    fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }])
  );
  const s = requireShape(
    extrude(pyramid, 1, 'pyramid', 2, false, {
      footprint: 50,
      position: [0, 0],
      shift: [0.5, 1],
    })
  );
  const [a, b, c] = s.vertices.slice(5, 8);
  const displacement = sub(s.vertices[8], mean([a, b, c]));
  const along = unit(sub(b, a));
  const normal = unit(cross(along, sub(c, a)));
  expect(dot(along, displacement)).toBeCloseTo(0.5);
  expect(dot(cross(normal, along), displacement)).toBeCloseTo(1);
  expect(Math.abs(dot(normal, displacement))).toBeCloseTo(2);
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
it('traces a kept half’s corners to the source and stores its new corners rounded', () => {
  // Through corners 1 and 2 and 70% up the edge from 0 to 4.
  const cut = sliceSolid(box, [
    { a: 1, b: 1, t: 0 },
    { a: 2, b: 2, t: 0 },
    { a: 0, b: 4, t: 0.7 },
  ]);
  const upper = [cut?.positive, cut?.negative]
    .map(requireShape)
    .find((half) => half.vertices.length === 8);
  if (!upper) throw new Error('Missing upper half');
  expect(cutSources(box, upper)).toEqual([1, 2, 4, 5, 6, 7, -1, -1]);
  expect(upper.vertices.slice(6)).toEqual(
    expect.arrayContaining([
      [-3, 2.8, 2],
      [-3, 2.8, -2],
    ])
  );
});
it('anchors the full outline to the original edges through three face picks', () => {
  const mesh = solidOf([{ ...box, id: 'box' }]);
  const cut = sliceSolid(box, [
    { face: 2, point: [0, 2, 2] },
    { face: 3, point: [3, 2, 0] },
    { face: 4, point: [0, 2, -2] },
  ]);
  if (!cut) throw new Error('Missing middle section');
  expect(cut.outline).toHaveLength(4);
  const centre = mean(box.vertices);
  expect(cut.outline.map((r) => pointOf(mesh, r))).toEqual(
    cut.section.vertices.map((p) => sub(p, centre))
  );
  expect(cut.outline.every((ref) => 'edge' in ref && ref.t === 0.5)).toBe(true);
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

it('cuts a square pyramid at the requested height into a frustum and its tip', () => {
  const solid = requireShape(
    fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }])
  );
  expect(parallelDepth(solid, 0)).toBe(6);
  const cut = sliceParallel(solid, 0, 2.4);
  if (!cut) throw new Error('missing cut');
  const base = requireShape(cut.negative);
  expect(base.vertices).toHaveLength(8);
  expect(base.vertices.slice(0, 4)).toEqual(solid.vertices.slice(0, 4));
  expect(requireShape(cut.positive).vertices).toHaveLength(5);
  expect(areaOf(cut.section, cut.section.faces[0])).toBeCloseTo(9);
  expect(cut.outline).toHaveLength(4);
  expect(sliceParallel(solid, 0, 0)).toBeNull();
  expect(sliceParallel(solid, 0, 6)).toBeNull();
});

it('measures perpendicular to an inclined face regardless of winding and origin', () => {
  const solid = requireShape(
    fromPreset([{ h: 6, id: 'p', kind: 'pyramid', w: 5 }])
  );
  for (const v of solid.vertices) v[0] += 4;
  const [a, b, c] = solid.faces[1].reverse().map((i) => solid.vertices[i]);
  const axis = unit(cross(sub(b, a), sub(c, a)));
  const cut = sliceParallel(solid, 1, 1.2345);
  if (!cut) throw new Error('missing cut');
  expect(requireShape(cut.negative).vertices).toEqual(
    expect.arrayContaining([a, b, c])
  );
  for (const v of cut.section.vertices)
    expect(Math.abs(dot(axis, sub(v, a)))).toBeCloseTo(1.2345, 9);
});
