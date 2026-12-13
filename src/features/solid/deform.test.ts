import { expect, it } from 'vitest';
import { edgesOf, fromPreset } from './construction';
import { rejoinFlatFaces } from './deform';
import { DEFAULT_TURN, turned, VIEWS } from './figure';
import { sub } from './mesh';
import {
  dragDelta,
  firstVertex,
  selectedIndices,
  toggleVertex,
  translated,
} from './moveSurface';
import { snapVertex } from './snapSurface';
import type { Surface } from './surface';

function requireShape(s: Surface | null) {
  if (!s) throw new Error('Expected a valid solid');
  return s;
}
const box = requireShape(
  fromPreset([{ d: 4, h: 3, id: 'b', kind: 'cuboid', w: 6 }])
);
it('splits only bent panels, preserving the vertex slots and closed shell', () => {
  const next = requireShape(translated(box, firstVertex, [0.5, 0, 0], true));
  expect(next.faces).toHaveLength(7);
  expect(next.vertices.slice(1)).toEqual(box.vertices.slice(1));
  expect(next.faces.reduce((n, f) => n + f.length, 0)).toBe(
    2 * edgesOf(next).length
  );
  const flat = requireShape(translated(next, firstVertex, [-0.5, 0, 0], true));
  expect(rejoinFlatFaces(flat, box.faces).faces).toEqual(box.faces);
  expect(rejoinFlatFaces(flat, next.faces).faces).toEqual(next.faces);
});
it('lifts an arbitrary corner off all three face planes', () => {
  const s = requireShape(translated(box, firstVertex, [0.5, 0.4, 0.2], true));
  expect(s.faces).toHaveLength(9);
  expect(s.vertices[0]).toEqual([-2.5, -1.1, 2.2]);
});
it('moves edge endpoints, whole faces and separate selected vertices rigidly', () => {
  const group = toggleVertex(firstVertex, 6);
  for (const selection of [
    group,
    { index: 0, kind: 'edge' },
    { index: 1, kind: 'face' },
  ] as const) {
    const moving = selectedIndices(box, selection);
    const next = requireShape(
      translated(box, selection, [0.25, 0.5, 0.25], true)
    );
    for (const [i, p] of next.vertices.entries())
      expect(sub(p, box.vertices[i])).toEqual(
        moving.includes(i) ? [0.25, 0.5, 0.25] : [0, 0, 0]
      );
  }
  expect(selectedIndices(box, toggleVertex(group, 0))).toEqual([6]);
});
it('uses a projected world axis and keeps it through snapping', () => {
  const [x, y] = turned([0, 0, 1], DEFAULT_TURN);
  const by = dragDelta(box, firstVertex, DEFAULT_TURN, [x, -y], {
    axis: 2,
    multi: false,
  });
  expect(by).toEqual([0, 0, 1]);
  expect(
    dragDelta(box, firstVertex, VIEWS.front, [1, 0], { axis: 2, multi: false })
  ).toBeNull();
  const snapped = snapVertex(box, 0, [0.04, 0, 0], DEFAULT_TURN, 50, {
    axis: 0,
    selection: firstVertex,
  });
  expect(snapped?.shape.vertices).toEqual(box.vertices);
});
it('blocks an edge passing through another sheet and a collapsed side', () => {
  const s: Surface = {
    faces: [
      [0, 1, 2, 3],
      [4, 5, 6],
    ],
    kind: 'surface',
    vertices: [
      [-2, 0, 2],
      [2, 0, 2],
      [2, 0, -2],
      [-2, 0, -2],
      [0, 1, 0],
      [1, 1, 0],
      [1, 2, 0],
    ],
  };
  expect(
    translated(s, { index: 4, kind: 'vertex' }, [0, -2, 0], true)
  ).toBeNull();
  expect(translated(box, firstVertex, [6, 0, 0], true)).toBeNull();
});
