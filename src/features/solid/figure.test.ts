import { expect, it } from 'vitest';
import {
  type Box,
  chain,
  DEFAULT_TURN,
  type Figure,
  figureOf,
  isSolidForm,
  isSolidMark,
  NEW_FORMS,
  nameId,
  project,
  type SolidMark,
  settledTurn,
  type Vec,
  VIEWS,
} from './figure';

/* A solid's drawing (Epo 2026-12-05, B1/P1): parallel projection, hidden edges
 * from face normals, edges chained so dashes run on, marks on corners. */

const FRAME: Box = { h: 400, w: 600, x: 0, y: 0 };
const cuboid = NEW_FORMS.cuboid;

/** How many straight pieces a figure's lines hold. */
const pieces = (lines: Vec[][]) =>
  lines.reduce((sum, line) => sum + line.length - 1, 0);

const draw = (
  form = cuboid,
  turn = DEFAULT_TURN,
  look: 'dashed' | 'hidden' | 'shown' = 'dashed',
  marks: SolidMark[] = []
): Figure => figureOf(project(form, turn, FRAME, 'box', 36), look, marks);

it('joins edges end to end into runs', () => {
  expect(
    chain([
      [0, 1],
      [3, 4],
      [1, 2],
      [2, 5],
    ])
  ).toEqual([
    [0, 1, 2, 5],
    [3, 4],
  ]);
});

it('dashes the three edges behind a cuboid seen from above', () => {
  const figure = draw();
  expect(pieces(figure.edges)).toBe(9);
  expect(pieces(figure.hidden)).toBe(3);
  // They meet at the one corner out of sight, so they dash as one run or two.
  expect(figure.hidden.length).toBeLessThanOrEqual(2);
  expect(pieces(draw(cuboid, DEFAULT_TURN, 'hidden').hidden)).toBe(0);
  const shown = draw(cuboid, DEFAULT_TURN, 'shown');
  expect([pieces(shown.edges), pieces(shown.hidden)]).toEqual([12, 0]);
});

it('draws a cube face on as its front square, the rest behind', () => {
  const figure = draw(NEW_FORMS.cube, VIEWS.front);
  expect([pieces(figure.edges), pieces(figure.hidden)]).toEqual([4, 8]);
});

it("draws a cylinder's side only where it is the outline", () => {
  const p = project(NEW_FORMS.cylinder, DEFAULT_TURN, FRAME, 'box', 36);
  const figure = figureOf(p, 'dashed', []);
  // A side line joins a bottom rim point to the one above it (48 apart).
  let sides = 0;
  for (const run of figure.edges)
    for (let i = 1; i < run.length; i++)
      if (
        Math.abs(p.points.indexOf(run[i]) - p.points.indexOf(run[i - 1])) === 48
      )
        sides += 1;
  expect(sides).toBe(2);
  expect(figure.hidden.length).toBeGreaterThan(0);
});

it('draws a sphere as its outline, its equator dashed behind', () => {
  const figure = draw(NEW_FORMS.sphere);
  expect(figure.circle?.r).toBeCloseTo((400 - 72) / 2);
  // The equator's 72 steps: the half behind in one dashed run.
  expect(pieces(figure.edges) + pieces(figure.hidden)).toBe(72);
  expect(figure.hidden).toHaveLength(1);
  expect(figure.names.map(({ text }) => text)).toEqual(['O']);
});

it('fits a card by its outline and the editor by the ball round it', () => {
  const inside = ([x, y]: Vec) =>
    x >= 36 - 1e-6 && x <= 564 + 1e-6 && y >= 36 - 1e-6 && y <= 364 + 1e-6;
  expect(draw().edges.flat().every(inside)).toBe(true);
  const scale = (yaw: number) =>
    project(cuboid, { pitch: 24, yaw }, FRAME, 'ball', 36).scale;
  expect(scale(-34)).toBeCloseTo(scale(70));
});

it('keeps a turn short of the poles and within a turn', () => {
  expect(settledTurn({ pitch: 120, yaw: 200 })).toEqual({
    pitch: 89.9,
    yaw: -160,
  });
});

it('draws a segment through the inside whole, one on a face behind dashed', () => {
  const marks: SolidMark[] = [
    { from: 0, id: 'ag', kind: 'cuboid', to: 6, type: 'segment' },
    { from: 0, id: 'ac', kind: 'cuboid', to: 2, type: 'segment' },
  ];
  const dashed = (pitch: number) =>
    Object.fromEntries(
      draw(cuboid, { pitch, yaw: -34 }, 'dashed', marks).marks.map(
        ({ dashed: behind, id }) => [id, behind]
      )
    );
  // From above the base faces away; from below it faces the viewer.
  expect(dashed(24)).toEqual({ ac: true, ag: false });
  expect(dashed(-24)).toEqual({ ac: false, ag: false });
  expect(
    draw(cuboid, DEFAULT_TURN, 'hidden', marks).marks.map(({ id }) => id)
  ).toEqual(['ag']);
});

it("marks an angle's arc and label, and an edge's length out from the solid", () => {
  const p = project(cuboid, DEFAULT_TURN, FRAME, 'box', 36);
  const [angle, length] = figureOf(p, 'dashed', [
    { at: [6, 0, 2], id: 'a', kind: 'cuboid', text: 'θ', type: 'angle' },
    { edge: [0, 1], id: 'l', kind: 'cuboid', text: '6 cm', type: 'length' },
  ]).marks;
  expect(angle.arc).toHaveLength(17);
  expect(angle.label?.text).toBe('θ');
  // The label sits 30 px past the edge's middle, away from the solid's middle.
  const middle: Vec = [
    (p.points[0][0] + p.points[1][0]) / 2,
    (p.points[0][1] + p.points[1][1]) / 2,
  ];
  const at = length.label?.at as Vec;
  expect(Math.hypot(at[0] - middle[0], at[1] - middle[1])).toBeCloseTo(30);
  expect(Math.hypot(at[0] - p.centre[0], at[1] - p.centre[1])).toBeGreaterThan(
    Math.hypot(middle[0] - p.centre[0], middle[1] - p.centre[1])
  );
});

it('names corners ABCD below and EFGH above, as renamed or hidden', () => {
  const names = (marks: SolidMark[]) =>
    draw(cuboid, DEFAULT_TURN, 'dashed', marks)
      .names.map(({ text }) => text)
      .join('');
  expect(names([])).toBe('ABCDEFGH');
  expect(
    names([
      {
        at: 0,
        id: nameId('cuboid', 0),
        kind: 'cuboid',
        text: 'P',
        type: 'name',
      },
      {
        at: 7,
        id: nameId('cuboid', 7),
        kind: 'cuboid',
        text: '',
        type: 'name',
      },
    ])
  ).toBe('PBCDEFG');
  expect(draw(NEW_FORMS.pyramid).names.map(({ text }) => text)).toEqual([
    ...'ABCDV',
  ]);
});

it('leaves out a mark on a corner the kind lacks', () => {
  const figure = draw(NEW_FORMS.prism, DEFAULT_TURN, 'dashed', [
    { from: 0, id: 's', kind: 'prism', to: 6, type: 'segment' },
    { from: 0, id: 't', kind: 'prism', to: [3, 4], type: 'segment' },
  ]);
  expect(figure.marks.map(({ id }) => id)).toEqual(['t']);
});

it('draws only the marks made on its kind', () => {
  const figure = draw(NEW_FORMS.prism, DEFAULT_TURN, 'dashed', [
    { from: 0, id: 'cube', kind: 'cube', to: 1, type: 'segment' },
    { at: 0, id: nameId('cube', 0), kind: 'cube', text: 'P', type: 'name' },
    { from: 0, id: 'prism', kind: 'prism', to: 1, type: 'segment' },
  ]);
  expect(figure.marks.map(({ id }) => id)).toEqual(['prism']);
  expect(figure.names[0].text).toBe('A');
});

it('takes a form with exactly its kind’s sizes, each from 1 to 20', () => {
  for (const form of Object.values(NEW_FORMS))
    expect(isSolidForm(form)).toBe(true);
  expect(isSolidForm({ kind: 'cuboid', r: 3 })).toBe(false);
  expect(isSolidForm({ a: 0.5, kind: 'cube' })).toBe(false);
  expect(isSolidForm({ a: 21, kind: 'cube' })).toBe(false);
  expect(isSolidForm({ a: 4, h: 4, kind: 'cube' })).toBe(false);
  expect(isSolidForm({ kind: 'torus', r: 3 })).toBe(false);
});

it("takes each mark by its type's keys", () => {
  const fits: Record<string, unknown>[] = [
    { at: 3, id: nameId('cube', 3), kind: 'cube', text: 'D', type: 'name' },
    { from: 0, id: 's', kind: 'cube', to: [1, 5], type: 'segment' },
    { at: [6, 0, 2], id: 'a', kind: 'cube', text: 'θ', type: 'angle' },
    { edge: [0, 1], id: 'l', kind: 'cube', text: '6 cm', type: 'length' },
  ];
  for (const mark of fits) expect(isSolidMark(mark)).toBe(true);
  for (const mark of [
    { at: 3, id: nameId('prism', 3), kind: 'cube', text: 'D', type: 'name' },
    { from: 0, id: 's', to: 1, type: 'segment' },
    { from: 0, id: 's', kind: 'torus', to: 1, type: 'segment' },
    { from: 0, id: 's', kind: 'cube', to: 8, type: 'segment' },
    { from: 0, id: 's', kind: 'cube', to: [1, 1], type: 'segment' },
    { at: [6, 0, 6], id: 'a', kind: 'cube', text: 'θ', type: 'angle' },
    {
      edge: [0, 1],
      id: 'l',
      kind: 'cube',
      text: 'x'.repeat(17),
      type: 'length',
    },
    { edge: [0, 1], id: 'l', kind: 'cube', text: '6', type: 'length', x: 1 },
  ])
    expect(isSolidMark(mark)).toBe(false);
});
