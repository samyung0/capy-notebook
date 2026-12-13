import { expect, it } from 'vitest';
import { frontFace } from './catch';
import { DEFAULT_TURN, project, turned, type Vec, VIEWS } from './figure';
import { dragDelta, firstVertex, fixedAxes, translated } from './moveSurface';
import type { Surface } from './surface';

const sheet: Surface = {
  faces: [
    [0, 1, 2, 3],
    [1, 2, 5, 4],
  ],
  kind: 'surface',
  vertices: [
    [-4, 0, 2],
    [0, 0, 2],
    [0, 0, -2],
    [-4, 0, -2],
    [-2, 3, 2],
    [-2, 3, -2],
  ],
};
const flap = { index: 1, kind: 'face' } as const;
const frame = { h: 400, w: 540, x: 0, y: 0 };
const view = (part: Surface) =>
  project([{ ...part, id: 's' }], DEFAULT_TURN, frame, 'ball', 50);

it('drags a vertex in its face, keeping the other pixels fixed while the bounding ball changes', () => {
  const p = view(sheet);
  const movement: Vec = [-26, 8];
  const by = dragDelta(sheet, firstVertex, p.turn, [
    movement[0] / p.scale,
    movement[1] / p.scale,
  ]);
  if (!by) throw new Error('no motion');
  expect(by[1]).toBeCloseTo(0);
  const next = translated(sheet, firstVertex, by);
  if (!next) throw new Error('invalid drag');
  const held = project([{ ...next, id: 's' }], p.turn, frame, 'ball', 50, {
    at: p.points[1],
    scale: p.scale,
    vertex: 1,
  });
  for (const [i, before] of p.points
    .slice(0, sheet.vertices.length)
    .entries()) {
    for (const [j, coordinate] of before.entries())
      expect(held.points[i][j]).toBeCloseTo(
        coordinate + (i === 0 ? movement[j] : 0),
        6
      );
  }
});

it('slides shared corners only along the fold and steps a selected axis in half units', () => {
  const corner = { index: 1, kind: 'vertex' } as const;
  expect(fixedAxes(sheet, corner)).toEqual([true, true, false]);
  const [x, y] = turned([0, 0, 1], DEFAULT_TURN);
  const by = dragDelta(sheet, corner, DEFAULT_TURN, [x * 0.8, -y * 0.8]);
  expect(by?.slice(0, 2).map(Math.abs)).toEqual([0, 0]);
  expect(by?.[2]).toBeCloseTo(0.8);
  expect(
    dragDelta(sheet, corner, DEFAULT_TURN, [x * 0.8, -y * 0.8], 2)
  ).toEqual([0, 0, 1]);
  expect(dragDelta(sheet, corner, VIEWS.front, [1, 1], 2)).toBeNull();
});

it('moves a face rigidly, refuses a warped or oversized face and preserves the source', () => {
  const moved = translated(sheet, flap, [0, 1, 0]);
  expect(moved?.vertices).toEqual([
    [-4, 0, 2],
    [0, 1, 2],
    [0, 1, -2],
    [-4, 0, -2],
    [-2, 4, 2],
    [-2, 4, -2],
  ]);
  expect(moved?.faces).toEqual(sheet.faces);
  expect(sheet.vertices[1]).toEqual([0, 0, 2]);
  expect(translated(sheet, firstVertex, [0, 1, 0])).toBeNull();
  expect(translated(sheet, flap, [0, 18, 0])).toBeNull();
});
it('selects the front sheet where two projected faces overlap', () => {
  const square: Surface = {
    faces: [
      [0, 1, 2, 3],
      [4, 5, 6, 7],
    ],
    kind: 'surface',
    vertices: [
      [-2, -2, -1],
      [2, -2, -1],
      [2, 2, -1],
      [-2, 2, -1],
      [-2, -2, 1],
      [2, -2, 1],
      [2, 2, 1],
      [-2, 2, 1],
    ],
  };
  const p = project([{ ...square, id: 's' }], VIEWS.front, frame, 'ball', 50);
  expect(frontFace(p, p.centre)?.flat.corners).toEqual([4, 5, 6, 7]);
});
