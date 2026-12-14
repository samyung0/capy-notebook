import { expect, it } from 'vitest';
import {
  canSection,
  extrude,
  fromPreset,
  hinges,
  sheetOf,
} from './construction';
import { figureOf, project, VIEWS } from './figure';
import { isSolidForm, NEW_PARTS, type SolidKind } from './form';
import { length3, sub } from './mesh';
import { netLayouts } from './net';
import type { Surface } from './surface';

function preset(kind: SolidKind) {
  const shape = fromPreset([{ ...NEW_PARTS[kind], id: 'test' }]);
  if (!shape) throw new Error(kind);
  return shape;
}
function distances(s: Surface) {
  return s.faces.flatMap((f) =>
    f.flatMap((a, i) =>
      f.slice(i + 1).map((b) => length3(sub(s.vertices[a], s.vertices[b])))
    )
  );
}
for (const kind of [
  'cube',
  'cuboid',
  'prism',
  'triangularPyramid',
  'rectangularPyramid',
  'pyramid',
] as const) {
  it(
    'unfolds and closes a ' + kind + ' around every base without stretching',
    () => {
      const s = preset(kind);
      const original = distances(s);
      for (const base of s.faces.keys()) {
        const layouts = netLayouts(s, base);
        expect(layouts.length).toBeGreaterThan(0);
        for (const layout of layouts)
          for (let amount = 0; amount <= 100; amount++) {
            const pose = layout.pose(amount);
            if (!pose)
              throw new Error('Missing pose ' + amount + ' for base ' + base);
            if (![0, 4, 30, 65, 99, 100].includes(amount)) continue;
            expect(isSolidForm([{ ...pose, id: 'test' }], () => true)).toBe(
              true
            );
            for (const [i, d] of distances(pose).entries())
              expect(d).toBeCloseTo(original[i], 7);
            if (amount === 0) expect(canSection(pose)).toBe(true);
            if (amount === 100) {
              expect(pose.vertices.every((v) => v[2] === 0)).toBe(true);
              expect(hinges(pose)).toHaveLength(2 * (s.faces.length - 1));
            }
          }
      }
    }
  );
}
it('opens the long cuboid strip near closure and reproduces the pose on the way back', () => {
  const box = preset('cuboid');
  const strip = netLayouts(box, 0)[7];
  expect(strip.parents).toEqual([0, 2, 0, 5, 3, 0]);
  const near = strip.pose(4);
  expect(near?.net?.open).toBe(4);
  expect(strip.pose(100)?.net?.open).toBe(100);
  expect(strip.pose(4)).toEqual(near);
  expect(netLayouts(box, 0)[7].pose(4)).toEqual(near);
});

it('recognises when unfolding would exceed the vertex budget', () => {
  const pentagon = sheetOf([
    [0, 0],
    [3, 0],
    [4, 2],
    [2, 4],
    [0, 2],
  ]);
  const prism = pentagon && extrude(pentagon, 0, 'prism', 3, true);
  if (!prism) throw new Error('Missing pentagonal prism');
  expect(canSection(prism)).toBe(true);
  expect(netLayouts(prism, 0)).toHaveLength(0);
});

it('keeps alternative cube layouts within the existing vertex cap', () => {
  const s = preset('cube');
  const options = netLayouts(s, 0);
  expect(options.length).toBeGreaterThan(1);
  for (const layout of options)
    expect(layout.pose(100)?.vertices).toHaveLength(14);
});

it('dashes five fold lines on a flat cube net independently of hidden edges', () => {
  const s = preset('cube');
  const pose = netLayouts(s, 0)[0].pose(100);
  if (!pose?.net) throw new Error('missing cube net');
  const p = project(
    [{ ...pose, id: 'test' }],
    VIEWS.front,
    { h: 500, w: 500, x: 0, y: 0 },
    'box',
    0
  );
  expect(figureOf(p, 'shown', []).hidden).toHaveLength(5);
  for (const patch of [
    { open: 101 },
    { parents: [0, 1, 2] },
    { vertices: [] },
    { extra: [] },
  ])
    expect(
      isSolidForm(
        [{ ...pose, id: 'test', net: { ...pose.net, ...patch } }],
        () => true
      )
    ).toBe(false);
});
