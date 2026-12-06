import { expect, it } from 'vitest';
import { isId } from '@/features/blocksuite/boardRules';
import { catchAt } from './catch';
import {
  type Box,
  chain,
  DEFAULT_TURN,
  degreesAt,
  type Figure,
  facesBend,
  figureOf,
  project,
  settledTurn,
  type Turn,
  type Vec,
  VIEWS,
} from './figure';
import {
  freeName,
  isSolidForm,
  isSolidMark,
  marksAfter,
  NEW_PARTS,
  NEW_TOPS,
  nameId,
  newForm,
  restack,
  SOLID_MARKS_MAX,
  type SolidForm,
  type SolidKind,
  type SolidMark,
} from './form';
import {
  add,
  dot,
  type Flat,
  flatOf,
  mul,
  placeOn,
  pointOf,
  solidOf,
  sub,
} from './mesh';

/* A solid's drawing (Epo 2026-12-05, B1/P1; 2026-12-06, S1/C1/H1): parallel
 * projection, hidden edges from face normals for the whole stack, edges chained
 * so dashes run on, and marks on points stored where they sit. */

const FRAME: Box = { h: 400, w: 600, x: 0, y: 0 };
const cuboid = newForm('cuboid');
const pyramid = newForm('pyramid');
const cylinder = newForm('cylinder');
const cylinderCone: SolidForm = [NEW_PARTS.cylinder, NEW_TOPS.cone];

/** How many straight pieces a figure's lines hold. */
const pieces = (lines: Vec[][]) =>
  lines.reduce((sum, line) => sum + line.length - 1, 0);

const projected = (form: SolidForm, turn: Turn = DEFAULT_TURN) =>
  project(form, turn, FRAME, 'box', 36);
const draw = (
  form: SolidForm = cuboid,
  turn: Turn = DEFAULT_TURN,
  look: 'dashed' | 'hidden' | 'shown' = 'dashed',
  marks: SolidMark[] = []
): Figure => figureOf(projected(form, turn), look, marks);
const marked = (figure: Figure, id: string) =>
  figure.marks.find((mark) => mark.id === id);

const corner = (part: number, index: number) => ({ corner: index, part });
const BASE = { face: 0, part: 0 };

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
  const figure = draw(newForm('cube'), VIEWS.front);
  expect([pieces(figure.edges), pieces(figure.hidden)]).toEqual([4, 8]);
});

it("draws a cylinder's side only where it is the outline", () => {
  const p = projected(cylinder);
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
  const figure = draw(newForm('sphere'));
  expect(figure.circle?.r).toBeCloseTo((400 - 72) / 2);
  // The equator's 72 steps: the half behind in one dashed run.
  expect(pieces(figure.edges) + pieces(figure.hidden)).toBe(72);
  expect(figure.hidden).toHaveLength(1);
  expect(figure.names.map(({ text }) => text)).toEqual(['O']);
});

it('draws a hemisphere as its dome over its rim, the rim behind dashed, and its centre', () => {
  const figure = draw(newForm('hemisphere'));
  // The dome's outline (48 steps) and the rim's front half are drawn; its back
  // half runs behind the dome.
  expect(pieces(figure.edges)).toBe(48 + 24);
  expect(pieces(figure.hidden)).toBe(24);
  expect(figure.dots).toHaveLength(1);
  // From below the flat face shows: the whole rim is drawn.
  expect(
    pieces(draw(newForm('hemisphere'), { pitch: -24, yaw: -34 }).hidden)
  ).toBe(0);
});

it('draws a frustum with both rims and two outline lines', () => {
  const figure = draw(newForm('frustum'));
  // The top rim whole; the bottom rim's back dashed, less than half of it as
  // the side leans in towards the viewer above.
  const behind = pieces(figure.hidden);
  expect(behind).toBeGreaterThan(12);
  expect(behind).toBeLessThan(24);
  expect(pieces(figure.edges)).toBe(48 + (48 - behind) + 2);
});

it('works out hidden edges for a stack: the rim under a cone is behind it at the back', () => {
  const figure = draw(cylinderCone);
  // The cylinder's bottom rim half dashed; the rim the cone stands on dashed
  // where both sides beside it face away (the cone's leans up, so less); the
  // face they share is inside and draws nothing of its own.
  const behind = pieces(figure.hidden);
  expect(behind).toBeGreaterThan(24);
  expect(behind).toBeLessThan(48);
  // Two rims of 48, two side lines up the cylinder, two up the cone.
  expect(pieces(figure.edges) + behind).toBe(96 + 4);
});

it('stacks a part on a top that takes it, and drops those that no longer fit', () => {
  expect(isSolidForm(cylinderCone)).toBe(true);
  expect(isSolidForm([NEW_PARTS.cube, NEW_TOPS.cuboid, NEW_TOPS.pyramid])).toBe(
    true
  );
  expect(isSolidForm([NEW_PARTS.cube, NEW_TOPS.cone])).toBe(false);
  expect(isSolidForm([NEW_PARTS.cone, NEW_TOPS.cone])).toBe(false);
  expect(isSolidForm([NEW_PARTS.cylinder, { h: 3, kind: 'hemisphere' }])).toBe(
    false
  );
  expect(restack(NEW_PARTS.cube, [NEW_TOPS.cone])).toEqual([NEW_PARTS.cube]);
  expect(restack(NEW_PARTS.frustum, [NEW_TOPS.hemisphere])).toEqual([
    NEW_PARTS.frustum,
    NEW_TOPS.hemisphere,
  ]);
  const tower = restack(NEW_PARTS.cube, [
    NEW_TOPS.cuboid,
    NEW_TOPS.cuboid,
    NEW_TOPS.cuboid,
    NEW_TOPS.pyramid,
  ]);
  expect(tower).toHaveLength(4);
});

it('names a stack’s corners on, the pyramid’s apex V', () => {
  const names = draw([NEW_PARTS.cuboid, NEW_TOPS.pyramid]).names.map(
    ({ text }) => text
  );
  expect(names.join('')).toBe('ABCDEFGHV');
  expect(
    draw([NEW_PARTS.cube, NEW_TOPS.cuboid])
      .names.map(({ text }) => text)
      .join('')
  ).toBe('ABCDEFGHIJKL');
});

it('fits a card by its outline and the editor by the ball round it', () => {
  const inside = ([x, y]: Vec) =>
    x >= 36 - 1e-6 && x <= 564 + 1e-6 && y >= 36 - 1e-6 && y <= 364 + 1e-6;
  expect(draw().edges.flat().every(inside)).toBe(true);
  expect(draw(newForm('hemisphere')).edges.flat().every(inside)).toBe(true);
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

it('keeps a point in its place on the solid when a size changes', () => {
  const ref = { edge: [1, 2] as [number, number], part: 0, t: 0.5 };
  for (const w of [6, 10]) {
    const solid = solidOf([
      { ...NEW_PARTS.cuboid, kind: 'cuboid', w } as never,
    ]);
    const [b, c] = [1, 2].map((i) => solid.vertices[solid.parts[0].corners[i]]);
    expect(pointOf(solid, ref)).toEqual(b.map((v, i) => (v + c[i]) / 2));
  }
  // A place on a rim stays at its angle round it.
  const rim = pointOf(solidOf(cylinder), { face: 0, part: 0, u: 0, v: 1 });
  expect(rim?.[2]).toBeCloseTo(2.5);
});

it('draws a segment through the inside whole, one on a face behind dashed', () => {
  const marks: SolidMark[] = [
    {
      from: corner(0, 0),
      id: 'ag',
      on: ['cuboid'],
      to: corner(0, 6),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 'ac',
      on: ['cuboid'],
      to: corner(0, 2),
      type: 'segment',
    },
  ];
  const dashed = (pitch: number) =>
    Object.fromEntries(
      draw(cuboid, { pitch, yaw: -34 }, 'dashed', marks).marks.map(
        ({ id, lines }) => [id, lines?.[0]?.dashed]
      )
    );
  // From above the base faces away; from below it faces the viewer.
  expect(dashed(24)).toEqual({ ac: true, ag: false });
  expect(dashed(-24)).toEqual({ ac: false, ag: false });
  expect(
    draw(cuboid, DEFAULT_TURN, 'hidden', marks).marks.map(
      ({ id, lines }) => `${id}:${lines?.length}`
    )
  ).toEqual(['ag:1', 'ac:0']);
});

it('dashes a diameter of a cylinder’s base from above, and a line up its side only behind', () => {
  // A at 180°, B at 0° on the base; C above B and D above A on the top.
  const rim = (face: number, u: number) => ({ face, part: 0, u, v: 0 });
  const marks: SolidMark[] = [
    {
      from: rim(0, -1),
      id: 'ab',
      on: ['cylinder'],
      to: rim(0, 1),
      type: 'segment',
    },
    {
      from: rim(0, 1),
      id: 'bc',
      on: ['cylinder'],
      to: rim(1, 1),
      type: 'segment',
    },
    {
      from: rim(0, -1),
      id: 'ac',
      on: ['cylinder'],
      to: rim(1, 1),
      type: 'segment',
    },
  ];
  const look = (yaw: number) =>
    Object.fromEntries(
      draw(cylinder, { pitch: 24, yaw }, 'dashed', marks).marks.map(
        ({ id, lines }) => [id, lines?.[0]?.dashed]
      )
    );
  // Turned so +x faces the viewer, then away.
  expect(look(-90)).toEqual({ ab: true, ac: false, bc: false });
  expect(look(90)).toEqual({ ab: true, ac: false, bc: true });
});

it('puts a right angle where a segment stands square on a face against another in it', () => {
  // The pyramid's height VO and OM to BC's middle, as the mock's.
  const o = { face: 0, part: 0, u: 0.5, v: 0.5 };
  const marks: SolidMark[] = [
    { from: corner(0, 4), id: 'vo', on: ['pyramid'], to: o, type: 'segment' },
    {
      from: o,
      id: 'om',
      on: ['pyramid'],
      to: { edge: [1, 2], part: 0, t: 0.5 },
      type: 'segment',
    },
  ];
  const figure = draw(pyramid, DEFAULT_TURN, 'dashed', marks);
  expect(marked(figure, 'vo')?.squares).toHaveLength(1);
  expect(marked(figure, 'om')?.squares).toHaveLength(0);
  // The base centre the marks use shows as a dot.
  expect(figure.dots).toHaveLength(1);
  // Alone, the height still takes its right angle at its foot.
  const alone = draw(pyramid, DEFAULT_TURN, 'dashed', [marks[0]]);
  expect(marked(alone, 'vo')?.squares).toHaveLength(1);
});

it("marks a line's angle with a face: its foot, the line to it on the face and the right angle", () => {
  // The mock's AG and ABCD: G's foot is C, AC lies on the base behind.
  const figure = draw(cuboid, DEFAULT_TURN, 'dashed', [
    {
      face: BASE,
      id: 'th',
      line: [corner(0, 0), corner(0, 6)],
      on: ['cuboid'],
      text: 'θ',
      type: 'lineFace',
    },
  ]);
  const mark = marked(figure, 'th');
  expect(mark?.lines?.map(({ dashed }) => dashed)).toEqual([true, false]);
  expect(mark?.squares).toHaveLength(1);
  expect(mark?.arc).toHaveLength(17);
  expect(mark?.label?.text).toBe('θ');
});

it('marks the angle between two faces from their shared edge’s middle', () => {
  // A pyramid's face VBC and its base: arms from BC's middle to V and across.
  const p = projected(pyramid);
  const figure = figureOf(p, 'dashed', [
    {
      faces: [{ face: 2, part: 0 }, BASE],
      id: 'a',
      on: ['pyramid'],
      text: 'α',
      type: 'faceAngle',
    },
  ]);
  const mark = marked(figure, 'a');
  expect(mark?.lines).toHaveLength(2);
  expect(mark?.lines?.[0].line[1]).toEqual(
    p.points[p.solid.parts[0].corners[4]]
  );
});

it('ends each arm of an angle between two faces inside its own face', () => {
  const bend = (form: SolidForm, faces: [number, number]) => {
    const solid = solidOf(form);
    const [a, b] = faces.map(
      (face) => flatOf(solid, { face, part: 0 }) as Flat
    );
    const found = facesBend(solid, a, b);
    if (!found) return null;
    const [na, nb] = [a, b].map((flat) => solid.faces[flat.face].normal);
    return {
      degrees: degreesAt(found.middle, ...found.arms),
      onFaces: !!(
        placeOn(solid, a, found.arms[0]) && placeOn(solid, b, found.arms[1])
      ),
      // The angle between the faces, from their outward normals.
      want: 180 - (Math.acos(dot(na, nb)) * 180) / Math.PI,
    };
  };
  // Two sides of a pyramid side by side, and a prism's end against a sloped
  // side: neither face is even about the edge.
  for (const found of [
    bend([{ h: 6, kind: 'pyramid', w: 5 }], [1, 2]),
    bend(newForm('prism'), [0, 3]),
  ]) {
    expect(found?.onFaces).toBe(true);
    expect(found?.degrees).toBeCloseTo(found?.want ?? 0);
  }
});

it('takes no angle between two faces in one plane', () => {
  // The front faces of a cube and the cuboid stacked on it.
  const solid = solidOf([NEW_PARTS.cube, NEW_TOPS.cuboid]);
  const [low, high] = [0, 1].map(
    (part) => flatOf(solid, { face: 2, part }) as Flat
  );
  expect(facesBend(solid, low, high)).toBeNull();
});

it('dashes a segment across the back faces of stacked cuboids, one plane', () => {
  const stack: SolidForm = [NEW_PARTS.cube, NEW_TOPS.cuboid];
  const figure = draw(stack, DEFAULT_TURN, 'dashed', [
    {
      from: corner(0, 3),
      id: 'back',
      on: ['cube', 'cuboid'],
      to: corner(1, 6),
      type: 'segment',
    },
  ]);
  expect(marked(figure, 'back')?.lines?.[0]?.dashed).toBe(true);
});

it('puts a place a hair past its face back on it', () => {
  const solid = solidOf(newForm('cube'));
  const base = flatOf(solid, BASE) as Flat;
  const [first, next] = base.corners
    .slice(0, 2)
    .map((id) => solid.vertices[id]);
  const past = add(first, mul(sub(next, first), 1 + 5e-7));
  expect(placeOn(solid, base, past)).toEqual({ u: 1, v: 0 });
});

it('moves marks with their own parts when a part comes off or changes kind', () => {
  const kinds: SolidKind[] = ['cube', 'cuboid', 'cuboid'];
  const on = (parts: number) => kinds.slice(0, parts);
  const segment = (id: string, part: number): SolidMark => ({
    from: corner(part, 4),
    id,
    on: on(part + 1),
    to: corner(part, 5),
    type: 'segment',
  });
  const name = (part: number, of: SolidKind[]): SolidMark => ({
    at: corner(part, 4),
    id: nameId(of, corner(part, 4)),
    on: of,
    text: 'P',
    type: 'name',
  });
  const marks: SolidMark[] = [
    segment('low', 0),
    segment('mid', 1),
    {
      at: { segment: 'mid' },
      id: 'mid-length',
      on: on(2),
      text: '3 cm',
      type: 'length',
    },
    segment('top', 2),
    name(2, on(3)),
  ];
  // The middle cuboid comes off with its marks; the top's move down with it.
  expect(marksAfter(marks, kinds, 1, null)).toEqual([
    marks[0],
    { ...segment('top', 1), on: ['cube', 'cuboid'] },
    name(1, ['cube', 'cuboid']),
  ]);
  // The cube turns to a cuboid: its own marks stay kept for a cube, those
  // above it alone show on.
  const turned = marksAfter(marks, kinds, 0, 'cuboid');
  expect(turned?.map(({ on: made }) => made.join(' '))).toEqual([
    'cube',
    'cuboid cuboid',
    'cuboid cuboid',
    'cuboid cuboid cuboid',
    'cuboid cuboid cuboid',
  ]);
  expect(turned?.[4]).toEqual(name(2, ['cuboid', 'cuboid', 'cuboid']));
  // Not past what the board takes of a run.
  const full = Array.from({ length: 2 * SOLID_MARKS_MAX }, (_, i) => ({
    ...segment(`kept-${i}`, 1),
    on: ['cuboid', 'cuboid'] as SolidKind[],
  }));
  expect(marksAfter([...full, marks[1]], kinds, 0, 'cuboid')).toBeNull();
});

it('moves the marks a stacked part makes on the face it stands on with it', () => {
  // A pyramid's height VO and slant line VA: O and A are stored on the part
  // below, whose top face the pyramid stands on.
  const centre = (part: number) => ({ face: 1, part, u: 0.5, v: 0.5 });
  const lines = (below: number, on: SolidKind[]): SolidMark[] => [
    {
      from: corner(below + 1, 4),
      id: 'vo',
      on,
      to: centre(below),
      type: 'segment',
    },
    {
      from: corner(below + 1, 4),
      id: 'va',
      on,
      to: corner(below, 4),
      type: 'segment',
    },
  ];
  // The cube under it turns to a cuboid: they stay on the pyramid.
  const turned = marksAfter(
    lines(0, ['cube', 'pyramid']),
    ['cube', 'pyramid'],
    0,
    'cuboid'
  );
  expect(turned).toEqual(lines(0, ['cuboid', 'pyramid']));
  const ids = draw(
    [NEW_PARTS.cuboid, NEW_TOPS.pyramid],
    DEFAULT_TURN,
    'dashed',
    turned ?? []
  ).marks.map(({ id }) => id);
  expect(ids).toEqual(['vo', 'va']);
  // The cuboid under it comes off: they go onto the cube's top, a mark on the
  // cuboid itself with it.
  const tower: SolidKind[] = ['cube', 'cuboid', 'pyramid'];
  const own: SolidMark = {
    from: corner(0, 4),
    id: 'own',
    on: ['cube', 'cuboid'],
    to: corner(1, 6),
    type: 'segment',
  };
  expect(marksAfter([...lines(1, tower), own], tower, 1, null)).toEqual(
    lines(0, ['cube', 'pyramid'])
  );
});

it('draws a placed point as a dot with its name', () => {
  const figure = draw(cylinder, DEFAULT_TURN, 'dashed', [
    {
      at: { face: 1, part: 0, u: 0, v: 0 },
      id: 'o',
      on: ['cylinder'],
      text: 'O′',
      type: 'point',
    },
  ]);
  expect(marked(figure, 'o')?.dot).toBeDefined();
  expect(figure.names.map(({ text }) => text)).toEqual(['O′']);
});

it('labels a segment and a round side’s outline', () => {
  const figure = draw(cylinderCone, DEFAULT_TURN, 'dashed', [
    {
      from: { face: 0, part: 0, u: 0, v: 0 },
      id: 'r',
      on: ['cylinder'],
      to: { face: 0, part: 0, u: 1, v: 0 },
      type: 'segment',
    },
    {
      at: { segment: 'r' },
      id: 'l1',
      on: ['cylinder'],
      text: '3 cm',
      type: 'length',
    },
    {
      at: { part: 0, side: 'right' },
      id: 'l2',
      on: ['cylinder'],
      text: '6 cm',
      type: 'length',
    },
    {
      at: { part: 1, side: 'right' },
      id: 'l3',
      on: ['cylinder', 'cone'],
      text: '5 cm',
      type: 'length',
    },
  ]);
  expect(
    figure.marks.flatMap(({ label }) => (label ? [label.text] : []))
  ).toEqual(['3 cm', '6 cm', '5 cm']);
});

it('draws the marks made on the parts in view, and keeps others for a change back', () => {
  const centre = { face: 0, part: 0, u: 0, v: 0 };
  const marks: SolidMark[] = [
    {
      from: centre,
      id: 'low',
      on: ['cylinder'],
      to: { ...centre, u: 1 },
      type: 'segment',
    },
    {
      from: centre,
      id: 'cone',
      on: ['cylinder', 'cone'],
      to: corner(1, 0),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 'cube',
      on: ['cube'],
      to: corner(0, 1),
      type: 'segment',
    },
  ];
  const ids = (form: SolidForm) =>
    draw(form, DEFAULT_TURN, 'dashed', marks).marks.map(({ id }) => id);
  expect(ids(cylinderCone)).toEqual(['low', 'cone']);
  // A cone taken away or swapped keeps the marks below it.
  expect(ids(cylinder)).toEqual(['low']);
  expect(ids([NEW_PARTS.cylinder, NEW_TOPS.hemisphere])).toEqual(['low']);
});

it('takes a form with exactly its kind’s sizes, each from 1 to 20', () => {
  for (const kind of Object.keys(NEW_PARTS) as (keyof typeof NEW_PARTS)[])
    expect(isSolidForm(newForm(kind))).toBe(true);
  expect(isSolidForm([{ kind: 'cuboid', r: 3 }])).toBe(false);
  expect(isSolidForm([{ a: 0.5, kind: 'cube' }])).toBe(false);
  expect(isSolidForm([{ a: 21, kind: 'cube' }])).toBe(false);
  expect(isSolidForm([{ a: 4, h: 4, kind: 'cube' }])).toBe(false);
  expect(isSolidForm([{ kind: 'torus', r: 3 }])).toBe(false);
  expect(isSolidForm(NEW_PARTS.cube)).toBe(false);
});

it("takes each mark by its type's keys and its refs' ranges", () => {
  const fits: Record<string, unknown>[] = [
    {
      at: corner(0, 3),
      id: nameId(['cube'], corner(0, 3)),
      on: ['cube'],
      text: 'D',
      type: 'name',
    },
    {
      at: { edge: [1, 2], part: 0, t: 0.25 },
      id: 'p',
      on: ['cube'],
      text: 'M',
      type: 'point',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: ['cube'],
      to: { face: 1, part: 0, u: 0.5, v: 0.5 },
      type: 'segment',
    },
    {
      at: [corner(0, 6), corner(0, 0), corner(0, 2)],
      id: 'a',
      on: ['cube'],
      text: 'θ',
      type: 'angle',
    },
    {
      face: BASE,
      id: 'f',
      line: [corner(0, 0), corner(0, 6)],
      on: ['cube'],
      text: 'θ',
      type: 'lineFace',
    },
    {
      faces: [BASE, { face: 2, part: 0 }],
      id: 'g',
      on: ['cube'],
      text: 'θ',
      type: 'faceAngle',
    },
    {
      at: { edge: [0, 1], part: 0 },
      id: 'l',
      on: ['cube'],
      text: '6 cm',
      type: 'length',
    },
    {
      at: { segment: 's' },
      id: 'm',
      on: ['cube'],
      text: '6 cm',
      type: 'length',
    },
    {
      at: { part: 1, side: 'left' },
      id: 'n',
      on: ['cylinder', 'cone'],
      text: '5 cm',
      type: 'length',
    },
    {
      at: corner(3, 4),
      id: 'v',
      on: ['cube', 'cuboid', 'cuboid', 'pyramid'],
      text: 'V',
      type: 'point',
    },
  ];
  for (const mark of fits) expect(isSolidMark(mark, isId)).toBe(true);
  for (const mark of [
    {
      at: corner(0, 3),
      id: nameId(['prism'], corner(0, 3)),
      on: ['cube'],
      text: 'D',
      type: 'name',
    },
    { from: corner(0, 0), id: 's', to: corner(0, 1), type: 'segment' },
    {
      from: corner(0, 0),
      id: 's',
      on: ['torus'],
      to: corner(0, 1),
      type: 'segment',
    },
    // Stacks that can't stand.
    {
      from: corner(0, 0),
      id: 's',
      on: ['sphere', 'sphere', 'sphere', 'sphere'],
      to: corner(0, 1),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: ['cube', 'cone'],
      to: corner(0, 1),
      type: 'segment',
    },
    // A segment named by no id.
    {
      at: { segment: 's'.repeat(129) },
      id: 'm',
      on: ['cube'],
      text: '6 cm',
      type: 'length',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: ['cube'],
      to: corner(0, 8),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: ['cube'],
      to: corner(1, 0),
      type: 'segment',
    },
    {
      at: { edge: [1, 1], part: 0, t: 0.5 },
      id: 'p',
      on: ['cube'],
      text: 'M',
      type: 'point',
    },
    {
      at: { edge: [1, 2], part: 0, t: 1.5 },
      id: 'p',
      on: ['cube'],
      text: 'M',
      type: 'point',
    },
    {
      at: { face: 0, part: 0, u: 2, v: 0 },
      id: 'p',
      on: ['cube'],
      text: 'M',
      type: 'point',
    },
    {
      at: { edge: [0, 1], part: 0 },
      id: 'l',
      on: ['cube'],
      text: 'x'.repeat(17),
      type: 'length',
    },
    {
      at: { edge: [0, 1], part: 0 },
      id: 'l',
      on: ['cube'],
      text: '6',
      type: 'length',
      x: 1,
    },
  ])
    expect(isSolidMark(mark, isId)).toBe(false);
});

it('names a placed point O at a centre, M at a midpoint, else the first free letter', () => {
  expect(freeName(new Set(['A', 'B', 'C', 'D', 'V']), 'centre')).toBe('O');
  expect(freeName(new Set(['O']), 'centre')).toBe('O′');
  expect(freeName(new Set(['A', 'B', 'C', 'D', 'V']), 'midpoint')).toBe('M');
  expect(freeName(new Set(['A', 'B']), 'point')).toBe('C');
});

it('catches midpoints with their tag, then edges, then the face nearest the viewer', () => {
  const p = projected(cuboid);
  const figure = figureOf(p, 'dashed', []);
  const [b, c] = [1, 2].map((i) => p.points[p.solid.parts[0].corners[i]]);
  const middle: Vec = [(b[0] + c[0]) / 2, (b[1] + c[1]) / 2];
  expect(catchAt(p, figure, [], middle)?.tag).toEqual({
    of: 'BC',
    type: 'midpoint',
  });
  const along: Vec = [b[0] + (c[0] - b[0]) * 0.2, b[1] + (c[1] - b[1]) * 0.2];
  const onEdge = catchAt(p, figure, [], along);
  expect(onEdge?.tag).toEqual({ of: 'BC', type: 'on' });
  expect('t' in (onEdge?.ref ?? {}) && onEdge?.ref).toMatchObject({
    t: expect.closeTo(0.2, 2),
  });
  // Inside the front face ABFE, off its centre: a place on it.
  const [a, f] = [0, 5].map((i) => p.points[p.solid.parts[0].corners[i]]);
  const onFace = catchAt(
    p,
    figure,
    [],
    [a[0] + (f[0] - a[0]) * 0.3, a[1] + (f[1] - a[1]) * 0.3]
  );
  expect(onFace?.tag).toEqual({ of: 'ABFE', type: 'on' });
});

it("catches the foot of a line dropped square onto a face from the line's first point", () => {
  const p = projected(pyramid);
  const figure = figureOf(p, 'dashed', []);
  const solid = p.solid;
  const apex = solid.vertices[solid.parts[0].corners[4]];
  const centre = p.points[solid.flats[solid.parts[0].flats[0]].centre];
  expect(catchAt(p, figure, [], centre, { from: apex })?.tag).toEqual({
    of: 'ABCD',
    type: 'perpendicular',
  });
  expect(catchAt(p, figure, [], centre)?.tag).toEqual({
    of: 'ABCD',
    type: 'centre',
  });
});
