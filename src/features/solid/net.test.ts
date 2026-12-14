import { expect, it } from 'vitest';
import {
  canSection,
  extrude,
  fromPreset,
  hinges,
  sheetOf,
} from './construction';
import { cardFigure, DEFAULT_TURN, figureOf, project, VIEWS } from './figure';
import { isSolidForm, NEW_PARTS, type SolidKind } from './form';
import { length3, netOrigins, solidOf, sub } from './mesh';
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

it('unfolds a pentagonal prism within the vertex budget', () => {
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
  // Two bases and five sides laid flat: 2 + 3 + 3 + 5 × 2 vertices.
  expect(netLayouts(prism, 0)[0].pose(100)?.vertices).toHaveLength(18);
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

it('keeps the four copies of the apex V when the original letters are enabled', () => {
  const s = preset('pyramid');
  for (const base of s.faces.keys()) {
    const flat = netLayouts(s, base)[0].pose(100);
    if (!flat?.net) throw new Error('Missing pyramid layout');
    const labels = [...'ABCDV'];
    const net = { ...flat.net, labels, showLabels: true };
    const part = { ...flat, id: 'sheet', net };
    const origins = netOrigins(flat.faces, s.faces);
    expect(isSolidForm([part], () => true)).toBe(true);
    const letters = solidOf([part]).corners.map((c) => c.letter);
    expect(letters).toEqual(origins?.map((i) => labels[i]));
    if (base !== 0) continue;
    const draw = (showLabels: boolean) =>
      cardFigure(
        [{ ...part, net: { ...net, showLabels } }],
        VIEWS.front,
        'shown',
        [],
        400,
        400
      )
        .names.map((n) => n.text)
        .join('');
    expect(draw(true)).toBe('ABCDVVVV');
    expect(draw(false)).toBe('ABCDEFGH');
    for (const patch of [
      { labels: ['A'] },
      { labels: [...'ABCD', 'VV'] },
      { showLabels: 1 },
      { faces: [s.faces[0].slice().reverse(), ...s.faces.slice(1)] },
    ])
      expect(
        isSolidForm([{ ...part, net: { ...net, ...patch } }], () => true)
      ).toBe(false);
  }
});

it('declutters the nearly folded strip and keeps a manually named corner', () => {
  const pose = netLayouts(preset('cuboid'), 0)[7].pose(4);
  if (!pose?.net) throw new Error('Missing cuboid layout');
  const part = { ...pose, id: 'sheet' };
  const figure = cardFigure([part], DEFAULT_TURN, 'dashed', [], 165, 140);
  expect(figure.names.length).toBeLessThan(pose.vertices.length);
  const hidden = pose.vertices.findIndex(
    (_, i) => !figure.names.some((n) => n.corner?.corner === i)
  );
  const marked = cardFigure(
    [part],
    DEFAULT_TURN,
    'dashed',
    [
      {
        at: { corner: hidden, part: 0 },
        id: 'name-sheet-surface-' + hidden,
        on: [{ id: 'sheet', kind: 'surface' }],
        text: 'X',
        type: 'name',
      },
    ],
    165,
    140
  );
  expect(marked.names.some((n) => n.text === 'X')).toBe(true);
});
