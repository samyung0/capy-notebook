import { expect, it } from 'vitest';
import { extrude, sheetOf } from './construction';
import { project, turned, type Vec, VIEWS } from './figure';
import { fixedCorner } from './moveSurface';
import { SolidView, sheetPlane, sheetValues } from './solidView';
import type { Surface } from './surface';

const sheet = sheetOf([
  [-3, -2],
  [3, -2],
  [3, 2],
  [-3, 2],
]);
if (!sheet) throw new Error('invalid sheet');
const box = extrude(sheet, 0, 'prism', 4);
if (!box) throw new Error('invalid box');
it('keeps the zoom anchor under the fingers as their midpoint moves', () => {
  const room = { h: 450, w: 600, x: 120, y: 20 };
  const view = new SolidView();
  const at = () =>
    project([{ ...box, id: 's' }], VIEWS.front, view.frame(room, 36), 'ball', 0)
      .points[0];
  const anchor = at();
  const moved: Vec = [anchor[0] + 12, anchor[1] - 20];
  view.change(room, 1.5, anchor, moved);
  const after = at();
  expect(after[0]).toBeCloseTo(moved[0]);
  expect(after[1]).toBeCloseTo(moved[1]);
  view.reset();
  expect(at()).toEqual(anchor);
});
it('distinguishes shape constraints from a saved cuboid preset', () => {
  expect(fixedCorner(box, 0)).toBe(true);
  expect(fixedCorner(sheet, 0)).toBe(false);
  expect(sheetPlane(box)).toBeNull();
  expect(sheetPlane(sheet)?.names).toEqual(['X', 'Z']);
});
it('reads an oblique cut in its plane with A as origin', () => {
  const slanted: Surface = {
    faces: [[0, 1, 2]],
    kind: 'surface',
    vertices: [
      [3, 0, 2],
      [0, 1, 2],
      [3, 0, -2],
    ],
  };
  const plane = sheetPlane(slanted);
  if (!plane) throw new Error('no plane');
  expect(sheetValues(plane, slanted.vertices[0])).toEqual([0, 0]);
  const depth = turned(slanted.vertices[0], plane.turn)[2];
  for (const v of slanted.vertices)
    expect(turned(v, plane.turn)[2]).toBeCloseTo(depth);
});
