import { expect, it } from 'vitest';
import { isId } from '@/features/blocksuite/boardRules';
import { catchAt } from './catch';
import {
  type Box,
  cardFigure,
  chain,
  DEFAULT_TURN,
  degreesAt,
  type Figure,
  facesBend,
  figureOf,
  project,
  segmentLength,
  segmentMarks,
  settledTurn,
  type Turn,
  turned,
  undefinedMarks,
  unturned,
  type Vec,
  VIEWS,
} from './figure';
import {
  freeName,
  isSolidForm,
  isSolidMark,
  type MarkPart,
  NEW_PARTS,
  NEW_TOPS,
  nameId,
  newForm,
  type PointRef,
  partSizes,
  restack,
  type SolidBase,
  type SolidForm,
  type SolidKind,
  type SolidMark,
  type SolidTop,
} from './form';
import {
  add,
  dot,
  type Flat,
  flatOf,
  length3,
  mul,
  placeOn,
  pointOf,
  solidOf,
  sub,
} from './mesh';
import { figureSvg } from './paint';

/* A solid's drawing (Epo 2026-12-05, B1/P1; 2026-12-06, S1/C1/H1): parallel
 * projection, hidden edges from face normals for the whole stack, edges chained
 * so dashes run on, and marks on points stored where they sit. */

const FRAME: Box = { h: 400, w: 600, x: 0, y: 0 };

/** A form of these parts bottom up, the n-th with id `p<n>`. */
const stack = (...parts: object[]) =>
  parts.map((part, i) => ({ ...part, id: `p${i}` })) as unknown as SolidForm;
/** `on` for a mark on the first parts of a `stack`, made on these kinds. */
const made = (...kinds: SolidKind[]): MarkPart[] =>
  kinds.map((kind, i) => ({ id: `p${i}`, kind }));

const cuboid = stack(NEW_PARTS.cuboid);
const pyramid = stack(NEW_PARTS.pyramid);
const cylinder = stack(NEW_PARTS.cylinder);
const cylinderCone = stack(NEW_PARTS.cylinder, NEW_TOPS.cone);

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

it('hides inset panel joins but keeps the rim, explicit lines and open creases', () => {
  const vertices = [
    [-3, 0, 3],
    [3, 0, 3],
    [3, 0, -3],
    [-3, 0, -3],
    [-1, 0, 1],
    [1, 0, 1],
    [1, 0, -1],
    [-1, 0, -1],
    [0, 3, 0],
  ];
  const ring = [
    [0, 1, 5, 4],
    [1, 2, 6, 5],
    [2, 3, 7, 6],
    [3, 0, 4, 7],
  ];
  const form = stack({
    faces: [...ring, [4, 5, 8], [5, 6, 8], [6, 7, 8], [7, 4, 8]],
    kind: 'surface',
    vertices,
  });
  expect(pieces(draw(form, DEFAULT_TURN, 'shown').edges)).toBe(12);
  expect(solidOf(form).markable.size).toBe(12);
  const segment: SolidMark = {
    from: corner(0, 0),
    id: 's',
    on: made('surface'),
    to: corner(0, 4),
    type: 'segment',
  };
  expect(
    marked(draw(form, DEFAULT_TURN, 'shown', [segment]), 's')?.lines
  ).toHaveLength(1);
  const strip = stack({
    faces: ring.slice(0, 3),
    kind: 'surface',
    vertices: vertices.slice(0, 8),
  });
  expect(pieces(draw(strip, DEFAULT_TURN, 'shown').edges)).toBe(10);
});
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
  const figure = draw(stack(NEW_PARTS.cube), VIEWS.front);
  expect([pieces(figure.edges), pieces(figure.hidden)]).toEqual([4, 8]);
});

it.each([
  ['triangularPyramid', 3, 'ABCV', 1 / 3, 112],
  ['rectangularPyramid', 4, 'ABCDV', 0.5, 150],
] as const)(
  'draws and turns a %s with the height attached to the base centroid',
  (kind, apex, letters, share, sideX) => {
    const form = stack({ d: 6, h: 4, kind, w: 8 });
    expect(partSizes(form, 0)).toEqual(['w', 'd', 'h']);
    const solid = solidOf(form);
    expect(solid.faces).toHaveLength(apex + 1);
    expect(solid.markable.size).toBe(2 * apex);
    const front = draw(form, VIEWS.front);
    expect(front.names.map((name) => name.text).join('')).toBe(letters);
    expect([pieces(front.edges), pieces(front.hidden)]).toEqual([
      3,
      2 * apex - 3,
    ]);
    expect(pieces(draw(form, VIEWS.top).edges)).toBe(2 * apex);

    const from = corner(0, apex);
    const to = { ...BASE, u: share, v: share };
    const height: SolidMark = {
      from,
      id: 'h',
      on: made(kind),
      to,
      type: 'segment',
    };
    const side = figureOf(
      project(form, VIEWS.side, { h: 250, w: 300, x: 0, y: 0 }, 'box', 36),
      'dashed',
      [height]
    );
    const line = side.marks[0].lines?.[0];
    expect(line?.style).toBe('dashed');
    expect(line?.line[0][0]).toBeCloseTo(sideX);
    expect(line?.line[0][1]).toBeCloseTo(49);
    expect(line?.line[1][0]).toBeCloseTo(sideX);
    expect(line?.line[1][1]).toBeCloseTo(201);

    for (const yaw of [-34, 10]) {
      const view = draw(form, { pitch: 24, yaw }, 'dashed', [height]);
      const square = view.marks[0].squares?.[0];
      if (!square)
        throw new Error('Missing right angle at the foot of the height');
      expect(square[1][0]).toBeGreaterThan(square[0][0]);
    }

    const resized = solidOf(stack({ d: 12, h: 7, kind, w: 10 }));
    const z = kind === 'triangularPyramid' ? 2 : 0;
    expect(pointOf(resized, from)).toEqual([0, 3.5, z]);
    expect(pointOf(resized, to)).toEqual([0, -3.5, z]);
    expect(pointOf(resized, { edge: [0, apex], part: 0, t: 0.5 })).toEqual([
      -2.5,
      0,
      (6 + z) / 2,
    ]);
  }
);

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
  const figure = draw(stack(NEW_PARTS.sphere));
  expect(figure.circle?.r).toBeCloseTo((400 - 72) / 2);
  // The equator's 72 steps: the half behind in one dashed run.
  expect(pieces(figure.edges) + pieces(figure.hidden)).toBe(72);
  expect(figure.hidden).toHaveLength(1);
  expect(figure.names.map(({ text }) => text)).toEqual(['O']);
});

it('draws a hemisphere as its dome over its rim, the rim behind dashed, its centre dotted only for a mark on it (Epo 2026-12-07)', () => {
  const figure = draw(stack(NEW_PARTS.hemisphere));
  // The dome's outline (48 steps) and the rim's front half are drawn; its back
  // half runs behind the dome.
  expect(pieces(figure.edges)).toBe(48 + 24);
  expect(pieces(figure.hidden)).toBe(24);
  expect(figure.dots).toEqual([]);
  const radius = draw(stack(NEW_PARTS.hemisphere), DEFAULT_TURN, 'dashed', [
    {
      from: { face: 0, part: 0, u: 0, v: 0 },
      id: 'r',
      on: made('hemisphere'),
      to: { face: 0, part: 0, u: 1, v: 0 },
      type: 'segment',
    },
  ]);
  expect(radius.dots).toHaveLength(1);
  // From below the flat face shows: the whole rim is drawn.
  expect(
    pieces(draw(stack(NEW_PARTS.hemisphere), { pitch: -24, yaw: -34 }).hidden)
  ).toBe(0);
});

it('draws a frustum with both rims and two outline lines', () => {
  const figure = draw(stack(NEW_PARTS.frustum));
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
  const fits = (...parts: object[]) => isSolidForm(stack(...parts), isId);
  expect(fits(NEW_PARTS.cylinder, NEW_TOPS.cone)).toBe(true);
  expect(fits(NEW_PARTS.cube, NEW_TOPS.cuboid, NEW_TOPS.pyramid)).toBe(true);
  expect(fits(NEW_PARTS.cube, NEW_TOPS.cone)).toBe(false);
  expect(fits(NEW_PARTS.cone, NEW_TOPS.cone)).toBe(false);
  expect(fits(NEW_PARTS.cylinder, { h: 3, kind: 'hemisphere' })).toBe(false);
  const restacked = (...parts: object[]) => {
    const [base, ...tops] = stack(...parts);
    return restack(base as SolidBase, tops as SolidTop[]).map(
      ({ kind }) => kind
    );
  };
  expect(restacked(NEW_PARTS.cube, NEW_TOPS.cone)).toEqual(['cube']);
  expect(restacked(NEW_PARTS.frustum, NEW_TOPS.hemisphere)).toEqual([
    'frustum',
    'hemisphere',
  ]);
  const tower = restacked(
    NEW_PARTS.cube,
    NEW_TOPS.cuboid,
    NEW_TOPS.cuboid,
    NEW_TOPS.cuboid,
    NEW_TOPS.pyramid
  );
  expect(tower).toHaveLength(4);
});

it('names a stack’s corners on, the pyramid’s apex V', () => {
  const names = draw(stack(NEW_PARTS.cuboid, NEW_TOPS.pyramid)).names.map(
    ({ text }) => text
  );
  expect(names.join('')).toBe('ABCDEFGHV');
  expect(
    draw(stack(NEW_PARTS.cube, NEW_TOPS.cuboid))
      .names.map(({ text }) => text)
      .join('')
  ).toBe('ABCDEFGHIJKL');
});

it('names a corner by its latest name mark, which Erase and renames take', () => {
  const form = stack(NEW_PARTS.cube, NEW_TOPS.pyramid);
  const [cube, pyramid] = made('cube', 'pyramid');
  const marks: SolidMark[] = [
    {
      at: corner(0, 4),
      id: nameId(cube, 4),
      on: [cube],
      text: 'P',
      type: 'name',
    },
    // E named again with the pyramid on it, on the pyramid's corner A.
    {
      at: corner(0, 0),
      id: nameId(pyramid, 0),
      on: [pyramid],
      text: 'Q',
      type: 'name',
    },
  ];
  const e = (list: SolidMark[]) =>
    draw(form, DEFAULT_TURN, 'dashed', list).names.find(
      ({ corner }) => corner?.part === 0 && corner.corner === 4
    );
  expect(e(marks)).toMatchObject({ mark: nameId(pyramid, 0), text: 'Q' });
  expect(e(marks.slice(0, 1))).toMatchObject({ mark: nameId(cube, 4) });
});

it('fits a card by its outline and the editor by the ball round it', () => {
  const inside = ([x, y]: Vec) =>
    x >= 36 - 1e-6 && x <= 564 + 1e-6 && y >= 36 - 1e-6 && y <= 364 + 1e-6;
  expect(draw().edges.flat().every(inside)).toBe(true);
  expect(draw(stack(NEW_PARTS.hemisphere)).edges.flat().every(inside)).toBe(
    true
  );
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

it('dashes a segment through the inside from any side, one on a face only behind (Epo 2026-12-07)', () => {
  const marks: SolidMark[] = [
    {
      from: corner(0, 0),
      id: 'ag',
      on: made('cuboid'),
      to: corner(0, 6),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 'ac',
      on: made('cuboid'),
      to: corner(0, 2),
      type: 'segment',
    },
  ];
  const dashed = (pitch: number) =>
    Object.fromEntries(
      draw(cuboid, { pitch, yaw: -34 }, 'dashed', marks).marks.map(
        ({ id, lines }) => [id, lines?.[0]?.style === 'dashed']
      )
    );
  // From above the base faces away; from below it faces the viewer.
  expect(dashed(24)).toEqual({ ac: true, ag: true });
  expect(dashed(-24)).toEqual({ ac: false, ag: true });
  expect(
    draw(cuboid, DEFAULT_TURN, 'hidden', marks).marks.map(
      ({ id, lines }) => `${id}:${lines?.length}`
    )
  ).toEqual(['ag:1', 'ac:0']);
  // Hidden edges shown: drawn whole.
  expect(
    marked(draw(cuboid, DEFAULT_TURN, 'shown', marks), 'ag')?.lines?.[0]
      ?.style === 'dashed'
  ).toBe(false);
});

const edgeAB = {
  from: corner(0, 0),
  id: 'ab',
  on: made('cuboid'),
  to: corner(0, 1),
  type: 'segment',
} as const;

it('stores four references for a plane angle and reuses a styled diagonal', () => {
  const form = stack(NEW_PARTS.cube);
  const angle: SolidMark = {
    at: [corner(0, 5), corner(0, 7), corner(0, 0), corner(0, 4)],
    id: 'bend',
    labelOffset: [25, 10],
    on: made('cube'),
    size: 20,
    text: 'β',
    type: 'planeAngle',
  };
  expect(isSolidMark(angle, isId)).toBe(true);
  expect(isSolidMark({ ...angle, at: angle.at.slice(1) }, isId)).toBe(false);
  const line: SolidMark = {
    ...edgeAB,
    from: angle.at[0],
    on: angle.on,
    style: 'dotted',
    to: angle.at[1],
  };
  for (const turn of [DEFAULT_TURN, { pitch: -25, yaw: 54 }]) {
    const fig = draw(form, turn, 'shown', [line, angle]);
    const larger = { ...angle, arcScale: 2, labelDistance: 0.5 };
    expect(isSolidMark(larger, isId)).toBe(true);
    expect(isSolidMark({ ...larger, arcScale: 99 }, isId)).toBe(false);
    const resized = marked(draw(form, turn, 'shown', [line, larger]), angle.id);
    expect(resized?.label).toEqual(marked(fig, angle.id)?.label);
    expect(resized?.arc).not.toEqual(marked(fig, angle.id)?.arc);
    const bend = marked(fig, angle.id);
    expect(bend?.lines).toHaveLength(2);
    expect(bend?.label).toMatchObject({ size: 20, text: 'β' });
    expect(bend?.arc).toBeDefined();
    expect(marked(fig, line.id)?.lines?.[0].style).toBe('dotted');
  }
});

it('keeps Auto and overrides interior, hidden and visible segments', () => {
  const ac = { ...edgeAB, to: corner(0, 2) };
  const ag = { ...edgeAB, to: corner(0, 6) };
  const view = (mark: SolidMark) =>
    marked(draw(cuboid, DEFAULT_TURN, 'dashed', [mark]), 'ab')?.lines?.[0];
  expect(view({ ...ag, style: 'auto' })).toEqual(view(ag));
  expect(view({ ...ag, style: 'solid' })).toMatchObject({
    style: 'solid',
    weight: 2,
  });
  expect(view({ ...edgeAB, style: 'dashed', weight: 1 })).toMatchObject({
    style: 'dashed',
    weight: 1,
  });
  const dotted = draw(cuboid, DEFAULT_TURN, 'hidden', [
    { ...ac, parallel: 2, style: 'dotted', weight: 3 },
  ]);
  expect(dotted.marks[0].lines?.[0]).toMatchObject({
    style: 'dotted',
    weight: 3,
  });
  expect(dotted.marks[0].chevrons).toHaveLength(2);
});

it('replaces only the mesh underneath the segment including a coincident back edge', () => {
  const ab = { ...edgeAB, style: 'dotted' } as const;
  expect(pieces(draw(cuboid, DEFAULT_TURN, 'shown', [ab]).edges)).toBe(11);
  const point = (t: number) => ({
    edge: [0, 1] as [number, number],
    part: 0,
    t,
  });
  const half = draw(cuboid, VIEWS.front, 'dashed', [{ ...ab, to: point(0.5) }]);
  const line = half.marks[0].lines?.[0].line;
  if (!line) throw new Error('Missing segment');
  const [[x, y], [middle]] = line;
  for (const runs of [half.edges, half.hidden]) {
    const bottom = runs.flatMap((run) => run.filter((point) => point[1] === y));
    expect(Math.min(...bottom.map((point) => point[0]))).toBe(x);
    expect(bottom.some((point) => point[0] === middle)).toBe(true);
    for (const run of runs)
      for (const [i, [a, b]] of run.entries()) {
        if (i && b === y && run[i - 1][1] === y)
          expect(Math.min(run[i - 1][0], a)).toBeGreaterThanOrEqual(middle);
      }
  }
});

it('keeps parallel chevrons facing the same way and skips short projections', () => {
  const ab: [Vec, Vec] = [
    [0, 0],
    [30, 0],
  ];
  const marks = segmentMarks(ab, 3);
  expect(marks).toHaveLength(3);
  expect(marks[1]).toEqual([
    [12, -5],
    [18, 0],
    [12, 5],
  ]);
  expect(segmentMarks([ab[1], ab[0]], 3)).toEqual(marks);
  expect(
    segmentMarks(
      [
        [0, 0],
        [0, 29],
      ],
      3
    )
  ).toHaveLength(0);
});

it('centres equal-length ticks on the span and separates them from parallel marks', () => {
  const paths = segmentMarks(
    [
      [0, 0],
      [100, 0],
    ],
    1,
    2
  );
  expect(paths).toEqual([
    [
      [62, -5],
      [68, 0],
      [62, 5],
    ],
    [
      [47.5, -5],
      [47.5, 5],
    ],
    [
      [52.5, -5],
      [52.5, 5],
    ],
  ]);
  expect(
    segmentMarks(
      [
        [100, 0],
        [0, 0],
      ],
      1,
      2
    )
  ).toEqual(paths);
  expect(
    segmentMarks(
      [
        [0, 0],
        [10, 0],
      ],
      0,
      1
    )
  ).toEqual([]);
  const fig = draw(cuboid, DEFAULT_TURN, 'dashed', [{ ...edgeAB, ticks: 3 }]);
  expect(marked(fig, 'ab')?.chevrons).toHaveLength(3);
});

it('draws an optional thin leader from an attached name and point', () => {
  const marks: SolidMark[] = [
    {
      at: corner(0, 0),
      id: nameId(cuboid[0], 0),
      labelOffset: [30, 10],
      leader: true,
      on: made('cuboid'),
      text: 'A',
      type: 'name',
    },
    {
      at: { edge: [0, 1], part: 0, t: 0.625 },
      id: 'm',
      labelOffset: [0, -42],
      leader: true,
      on: made('cuboid'),
      text: 'M',
      type: 'point',
    },
  ];
  for (const mark of marks) {
    expect(isSolidMark(mark, isId)).toBe(true);
    const fig = draw(cuboid, DEFAULT_TURN, 'dashed', [mark]);
    expect(figureSvg(fig, { ink: '#111', quiet: '#222' })).toContain(
      'stroke-width="0.8"'
    );
  }
});

it('checks style, weight, ticks and parallel keys only on segments', () => {
  for (const style of ['auto', 'solid', 'dashed', 'dotted'])
    expect(
      isSolidMark({ ...edgeAB, parallel: 3, style, ticks: 2, weight: 1 }, isId)
    ).toBe(true);
  for (const extra of [
    { style: 'dash' },
    { weight: 0 },
    { weight: 1.5 },
    { ticks: 4 },
    { ticks: 0 },
    { leader: true },
    { parallel: 4 },
    { parallel: '1' },
    { parallel: null },
  ])
    expect(isSolidMark({ ...edgeAB, ...extra }, isId)).toBe(false);
  expect(
    isSolidMark(
      {
        at: corner(0, 0),
        id: 'p',
        on: made('cuboid'),
        style: 'solid',
        text: 'P',
        type: 'point',
      },
      isId
    )
  ).toBe(false);
});

it('dashes a radius on the face a cone covers, not a line out through the air beside a tall cone', () => {
  const centre = { face: 1, part: 0, u: 0, v: 0 };
  const radius: SolidMark = {
    from: centre,
    id: 'r',
    on: made('cylinder'),
    to: { face: 1, part: 0, u: 1, v: 0 },
    type: 'segment',
  };
  const look = (form: SolidForm, mark: SolidMark) =>
    marked(draw(form, DEFAULT_TURN, 'dashed', [mark]), mark.id)?.lines?.[0]
      ?.style === 'dashed';
  expect(look(cylinderCone, radius)).toBe(true);
  // A frustum narrowing less steeply than the cone on it: from its bottom
  // rim the line to the apex leaves the solid, to its top's middle it stays in.
  const notched = stack(NEW_PARTS.frustum, { ...NEW_TOPS.cone, h: 10 });
  const rim = { face: 0, part: 0, u: 1, v: 0 };
  const on = made('frustum', 'cone');
  expect(
    look(notched, {
      from: rim,
      id: 'out',
      on,
      to: corner(1, 0),
      type: 'segment',
    })
  ).toBe(false);
  expect(
    look(notched, { from: rim, id: 'in', on, to: centre, type: 'segment' })
  ).toBe(true);
});

it('dashes a diameter of a cylinder’s base from above, a line up its side only behind, and one across its inside', () => {
  // A at 180°, B at 0° on the base; C above B and D above A on the top.
  const rim = (face: number, u: number) => ({ face, part: 0, u, v: 0 });
  const marks: SolidMark[] = [
    {
      from: rim(0, -1),
      id: 'ab',
      on: made('cylinder'),
      to: rim(0, 1),
      type: 'segment',
    },
    {
      from: rim(0, 1),
      id: 'bc',
      on: made('cylinder'),
      to: rim(1, 1),
      type: 'segment',
    },
    {
      from: rim(0, -1),
      id: 'ac',
      on: made('cylinder'),
      to: rim(1, 1),
      type: 'segment',
    },
  ];
  const look = (yaw: number) =>
    Object.fromEntries(
      draw(cylinder, { pitch: 24, yaw }, 'dashed', marks).marks.map(
        ({ id, lines }) => [id, lines?.[0]?.style === 'dashed']
      )
    );
  // Turned so +x faces the viewer, then away.
  expect(look(-90)).toEqual({ ab: true, ac: true, bc: false });
  expect(look(90)).toEqual({ ab: true, ac: true, bc: true });
});

it('draws missing angle arms and leaves edges and styled segments alone', () => {
  const on = made('cuboid');
  const angle: SolidMark = {
    at: [corner(0, 2), corner(0, 0), corner(0, 5)],
    id: 'a',
    on,
    text: 'θ',
    type: 'angle',
  };
  expect(
    marked(draw(cuboid, DEFAULT_TURN, 'shown', [angle]), 'a')?.lines
  ).toHaveLength(2);
  const figure = draw(cuboid, DEFAULT_TURN, 'shown', [
    {
      ...angle,
      at: [{ edge: [0, 1], part: 0, t: 0.5 }, corner(0, 0), corner(0, 5)],
    },
    {
      from: corner(0, 0),
      id: 's',
      on,
      style: 'dotted',
      to: corner(0, 5),
      type: 'segment',
    },
  ]);
  expect(marked(figure, 'a')?.lines).toHaveLength(0);
  expect(marked(figure, 's')?.lines?.[0].style).toBe('dotted');
});

it('puts a right angle where a segment stands square on a face against another in it', () => {
  // The pyramid's height VO and OM to BC's middle, as the mock's.
  const o = { face: 0, part: 0, u: 0.5, v: 0.5 };
  const marks: SolidMark[] = [
    {
      from: corner(0, 4),
      id: 'vo',
      on: made('pyramid'),
      to: o,
      type: 'segment',
    },
    {
      from: o,
      id: 'om',
      on: made('pyramid'),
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
      on: made('cuboid'),
      text: 'θ',
      type: 'lineFace',
    },
  ]);
  const mark = marked(figure, 'th');
  expect(mark?.lines?.map(({ style }) => style === 'dashed')).toEqual([
    true,
    false,
  ]);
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
      on: made('pyramid'),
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
    bend(stack({ h: 6, kind: 'pyramid', w: 5 }), [1, 2]),
    bend(stack(NEW_PARTS.prism), [0, 3]),
  ]) {
    expect(found?.onFaces).toBe(true);
    expect(found?.degrees).toBeCloseTo(found?.want ?? 0);
  }
});

it('takes no angle between two faces in one plane', () => {
  // The front faces of a cube and the cuboid stacked on it.
  const solid = solidOf(stack(NEW_PARTS.cube, NEW_TOPS.cuboid));
  const [low, high] = [0, 1].map(
    (part) => flatOf(solid, { face: 2, part }) as Flat
  );
  expect(facesBend(solid, low, high)).toBeNull();
});

it('dashes a segment across the back faces of stacked cuboids, one plane', () => {
  const figure = draw(
    stack(NEW_PARTS.cube, NEW_TOPS.cuboid),
    DEFAULT_TURN,
    'dashed',
    [
      {
        from: corner(0, 3),
        id: 'back',
        on: made('cube', 'cuboid'),
        to: corner(1, 6),
        type: 'segment',
      },
    ]
  );
  expect(marked(figure, 'back')?.lines?.[0]?.style === 'dashed').toBe(true);
});

it('puts a place a hair past its face back on it', () => {
  const solid = solidOf(stack(NEW_PARTS.cube));
  const base = flatOf(solid, BASE) as Flat;
  const [first, next] = base.corners
    .slice(0, 2)
    .map((id) => solid.vertices[id]);
  const past = add(first, mul(sub(next, first), 1 + 5e-7));
  expect(placeOn(solid, base, past)).toEqual({ u: 1, v: 0 });
});

it('draws a placed point as a dot with its name', () => {
  const figure = draw(cylinder, DEFAULT_TURN, 'dashed', [
    {
      at: { face: 1, part: 0, u: 0, v: 0 },
      id: 'o',
      on: made('cylinder'),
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
      on: made('cylinder'),
      to: { face: 0, part: 0, u: 1, v: 0 },
      type: 'segment',
    },
    {
      at: { segment: 'r' },
      id: 'l1',
      on: made('cylinder'),
      text: '3 cm',
      type: 'length',
    },
    {
      at: { part: 0, side: 'right' },
      id: 'l2',
      on: made('cylinder'),
      text: '6 cm',
      type: 'length',
    },
    {
      at: { part: 1, side: 'right' },
      id: 'l3',
      on: made('cylinder', 'cone'),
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
      on: made('cylinder'),
      to: { ...centre, u: 1 },
      type: 'segment',
    },
    {
      from: centre,
      id: 'cone',
      on: made('cylinder', 'cone'),
      to: corner(1, 0),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 'cube',
      on: made('cube'),
      to: corner(0, 1),
      type: 'segment',
    },
  ];
  const ids = (form: SolidForm) =>
    draw(form, DEFAULT_TURN, 'dashed', marks).marks.map(({ id }) => id);
  expect(ids(cylinderCone)).toEqual(['low', 'cone']);
  // A cone taken away or swapped keeps the marks below it.
  expect(ids(cylinder)).toEqual(['low']);
  expect(ids(stack(NEW_PARTS.cylinder, NEW_TOPS.hemisphere))).toEqual(['low']);
});

it('takes a form with exactly its kind’s sizes, each from 1 to 20', () => {
  for (const kind of Object.keys(NEW_PARTS) as (keyof typeof NEW_PARTS)[])
    expect(isSolidForm(newForm(kind), isId)).toBe(true);
  for (const form of [
    stack({ kind: 'cuboid', r: 3 }),
    stack({ h: 4, kind: 'triangularPyramid', w: 5 }),
    stack({ d: 21, h: 4, kind: 'rectangularPyramid', w: 5 }),
    stack(NEW_PARTS.triangularPyramid, NEW_TOPS.pyramid),
    stack(NEW_PARTS.cuboid, { h: 4, kind: 'rectangularPyramid' }),
    stack({ a: 0.5, kind: 'cube' }),
    stack({ a: 21, kind: 'cube' }),
    stack({ a: 4, h: 4, kind: 'cube' }),
    stack({ kind: 'torus', r: 3 }),
    [NEW_PARTS.cube],
    [{ ...NEW_PARTS.cube, id: 'a b' }],
    [
      { ...NEW_PARTS.cube, id: 'p' },
      { ...NEW_TOPS.cuboid, id: 'p' },
    ],
    NEW_PARTS.cube,
  ])
    expect(isSolidForm(form, isId)).toBe(false);
});

it("takes each mark by its type's keys and its refs' ranges", () => {
  const fits: Record<string, unknown>[] = [
    {
      at: corner(0, 3),
      id: nameId({ id: 'p0', kind: 'cube' }, 3),
      on: made('cube'),
      text: 'D',
      type: 'name',
    },
    {
      at: { edge: [1, 2], part: 0, t: 0.25 },
      id: 'p',
      on: made('cube'),
      text: 'M',
      type: 'point',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: made('cube'),
      to: { face: 1, part: 0, u: 0.5, v: 0.5 },
      type: 'segment',
    },
    {
      at: [corner(0, 6), corner(0, 0), corner(0, 2)],
      id: 'a',
      on: made('cube'),
      text: 'θ',
      type: 'angle',
    },
    {
      face: BASE,
      id: 'f',
      line: [corner(0, 0), corner(0, 6)],
      on: made('cube'),
      text: 'θ',
      type: 'lineFace',
    },
    {
      faces: [BASE, { face: 2, part: 0 }],
      id: 'g',
      on: made('cube'),
      text: 'θ',
      type: 'faceAngle',
    },
    {
      at: { edge: [0, 1], part: 0 },
      id: 'l',
      on: made('cube'),
      text: '6 cm',
      type: 'length',
    },
    {
      at: { segment: 's' },
      id: 'm',
      on: made('cube'),
      text: '6 cm',
      type: 'length',
    },
    {
      at: { part: 1, side: 'left' },
      id: 'n',
      on: made('cylinder', 'cone'),
      text: '5 cm',
      type: 'length',
    },
    {
      at: [corner(0, 0), corner(1, 4), corner(2, 4)],
      id: 'v',
      on: made('cube', 'cuboid', 'pyramid'),
      text: 'θ',
      type: 'angle',
    },
  ];
  for (const mark of fits) expect(isSolidMark(mark, isId)).toBe(true);
  for (const mark of [
    {
      at: corner(0, 3),
      id: nameId({ id: 'p0', kind: 'prism' }, 3),
      on: made('cube'),
      text: 'D',
      type: 'name',
    },
    { from: corner(0, 0), id: 's', to: corner(0, 1), type: 'segment' },
    {
      from: corner(0, 0),
      id: 's',
      on: [{ id: 'p0', kind: 'torus' }],
      to: corner(0, 1),
      type: 'segment',
    },
    // On four parts, on one part twice, on a part by no id.
    {
      from: corner(0, 0),
      id: 's',
      on: made('cube', 'cuboid', 'cuboid', 'pyramid'),
      to: corner(0, 1),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: [
        { id: 'p0', kind: 'cube' },
        { id: 'p0', kind: 'cuboid' },
      ],
      to: corner(1, 1),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: [{ id: 'p 0', kind: 'cube' }],
      to: corner(0, 1),
      type: 'segment',
    },
    // A segment named by no id.
    {
      at: { segment: 's'.repeat(129) },
      id: 'm',
      on: made('cube'),
      text: '6 cm',
      type: 'length',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: made('cube'),
      to: corner(0, 8),
      type: 'segment',
    },
    {
      from: corner(0, 0),
      id: 's',
      on: made('cube'),
      to: corner(1, 0),
      type: 'segment',
    },
    {
      at: { edge: [1, 1], part: 0, t: 0.5 },
      id: 'p',
      on: made('cube'),
      text: 'M',
      type: 'point',
    },
    {
      at: { edge: [1, 2], part: 0, t: 1.5 },
      id: 'p',
      on: made('cube'),
      text: 'M',
      type: 'point',
    },
    {
      at: { face: 0, part: 0, u: 2, v: 0 },
      id: 'p',
      on: made('cube'),
      text: 'M',
      type: 'point',
    },
    {
      at: { edge: [0, 1], part: 0 },
      id: 'l',
      on: made('cube'),
      text: 'x'.repeat(17),
      type: 'length',
    },
    {
      at: { edge: [0, 1], part: 0 },
      id: 'l',
      on: made('cube'),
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

it('splits an edge exactly behind a two-sided face and recomputes on rotation', () => {
  const form = stack({
    faces: [
      [0, 1, 2],
      [3, 4, 5, 6],
    ],
    kind: 'surface',
    vertices: [
      [-3, 0, 0],
      [3, 0, 0],
      [0, -3, 0],
      [-1, -1, 1],
      [1, -1, 1],
      [1, 1, 1],
      [-1, 1, 1],
    ],
  });
  expect(isSolidForm(form, isId)).toBe(true);
  const front = draw(form, VIEWS.front);
  expect(front.hidden).toHaveLength(1);
  const [a, b] = front.hidden[0];
  expect(b[0] - a[0]).toBeCloseTo(164, 3);
  expect(pieces(front.edges)).toBe(8);
  const covered = draw(form, VIEWS.front, 'hidden', [
    {
      from: corner(0, 0),
      id: 'm',
      on: made('surface'),
      parallel: 2,
      to: corner(0, 1),
      type: 'segment',
    },
  ]);
  const arrows = marked(covered, 'm')?.chevrons;
  expect(arrows).toHaveLength(2);
  expect(arrows?.flat().every(([x]) => x < a[0] || x > b[0])).toBe(true);
  expect(draw(form, { pitch: 0, yaw: 180 }).hidden).toHaveLength(3);
  expect(draw(form, VIEWS.front, 'hidden').hidden).toHaveLength(0);
  expect(pieces(draw(form, VIEWS.front, 'shown').edges)).toBe(7);
});

it('keeps all eight names distinct when four pairs of corners coincide', () => {
  const names = draw(cuboid, VIEWS.front).names;
  expect(new Set(names.map((n) => n.at.join(','))).size).toBe(8);
});

it('accepts only flat convex faces in boundary order and checks references', () => {
  const vertices = [
    [-2, 0, 1],
    [2, 0, 1],
    [1, 0, -1],
    [-1, 0, -1],
  ];
  const form = (faces: number[][]) =>
    stack({ faces, kind: 'surface', vertices });
  expect(isSolidForm(form([[0, 1, 2, 3]]), isId)).toBe(true);
  expect(
    pointOf(solidOf(form([[0, 1, 2, 3]])), { face: 0, part: 0, u: 0.5, v: 0.5 })
  ).toEqual([0, 0, 0]);
  expect(
    pointOf(solidOf(form([[0, 1, 2, 3]])), { face: 0, part: 0, u: 0, v: 1 })
  ).toBeNull();
  for (const faces of [
    [[0, 2, 1, 3]],
    [[0, 1, 2, 4]],
    [
      [0, 1, 2, 3],
      [3, 2, 1, 0],
    ],
  ])
    expect(isSolidForm(form(faces), isId)).toBe(false);
  vertices[3][1] = 1;
  expect(isSolidForm(form([[0, 1, 2, 3]]), isId)).toBe(false);
});

it('keeps a folded sheet’s face marks attached and D clear of AD at two scales', () => {
  const form = stack({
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
  });
  const s = solidOf(form);
  const m = pointOf(s, { face: 0, part: 0, u: 0.5, v: 0.5 });
  expect(m).toEqual([0, -1.5, 0]);
  if (m) expect(placeOn(s, s.flats[0], m)).toEqual({ u: 0.5, v: 0.5 });
  for (const w of [360, 930]) {
    const p = project(
      form,
      DEFAULT_TURN,
      { h: 560, w, x: 0, y: 0 },
      'ball',
      44
    );
    const d = figureOf(p, 'dashed', []).names.find((n) => n.text === 'D');
    if (!d) throw new Error('D is missing');
    const [[x, y], , , [u, v]] = p.points;
    const [a, b] = d.at;
    const t = Math.min(
      1,
      Math.max(
        0,
        ((a - x) * (u - x) + (b - y) * (v - y)) / ((u - x) ** 2 + (v - y) ** 2)
      )
    );
    const distance = Math.hypot(a - x - t * (u - x), b - y - t * (v - y));
    expect(distance).toBeGreaterThan(8);
  }
});

it('draws a round section as one closed outline and optionally fills its interior', () => {
  const mark: SolidMark = {
    at: { bearing: 20, part: 0, t: 0.5, tilt: 30 },
    id: 'cut',
    on: made('cylinder'),
    shaded: true,
    type: 'section',
  };
  const filled = draw(cylinder, DEFAULT_TURN, 'hidden', [mark]).marks[0];
  const rim = filled.shade;
  if (!rim) throw new Error('Missing section fill');
  expect(rim.length).toBeGreaterThan(3);
  expect(filled.lines).toEqual([
    { line: [...rim, rim[0]], style: 'solid', weight: 3 },
  ]);
  const outline = draw(cylinder, DEFAULT_TURN, 'shown', [
    { ...mark, shaded: false },
  ]).marks[0];
  expect(outline.lines).toEqual(filled.lines);
  expect(outline.shade).toBeUndefined();
});

it('keeps manual labels relative to the vertex and edge across rotations', () => {
  const on = made('cuboid');
  const marks: SolidMark[] = [
    {
      at: corner(0, 0),
      id: 'name-p0-cuboid-0',
      labelOffset: [12, -20],
      on,
      text: 'P',
      type: 'name',
    },
    {
      at: { edge: [0, 1], part: 0, t: 0.25 },
      id: 'edge',
      labelOffset: [-10, 30],
      on,
      text: 'Base',
      type: 'text',
    },
  ];
  for (const turn of [DEFAULT_TURN, VIEWS.front]) {
    const p = project(cuboid, turn, { h: 250, w: 300, x: 0, y: 0 }, 'box', 36);
    const figure = figureOf(p, 'dashed', marks);
    const [[x, y], [u, v]] = p.points;
    expect(figure.names[0].at).toEqual([x + 12, y - 20]);
    expect(figure.marks[0].label?.at[0]).toBeCloseTo(x * 0.75 + u * 0.25 - 10);
    expect(figure.marks[0].label?.at[1]).toBeCloseTo(y * 0.75 + v * 0.25 + 30);
    expect(figure.marks[0].lines).toHaveLength(1);
  }
});

it('leaves text on the card when turned and carries attached text with its face or edge', () => {
  const text: SolidMark = {
    at: { part: 0, x: 0.2, y: 0.8 },
    id: 't',
    on: made('cuboid'),
    size: 23,
    text: 'Free',
    type: 'text',
  };
  const marks: SolidMark[] = [
    text,
    {
      ...text,
      at: { face: 1, part: 0, u: 0.4, v: 0.35 },
      id: 'face',
      text: 'Face',
    },
    {
      ...text,
      at: { edge: [1, 2], part: 0, t: 0.5 },
      id: 'edge',
      text: 'Edge',
    },
  ];
  const card = (turn: Turn) =>
    cardFigure(cuboid, turn, 'dashed', marks, 500, 400);
  const a = card(DEFAULT_TURN),
    b = card(VIEWS.top);
  expect(a.marks.map((m) => m.label?.size)).toEqual([23, 23, 23]);
  expect(figureSvg(a, { ink: '#111', quiet: '#222' })).toContain(
    'font-size="23"'
  );
  expect(a.marks[0].label?.at).toEqual([100, 320]);
  expect(a.marks[0].label).toEqual(b.marks[0].label);
  for (const i of [1, 2]) {
    expect(a.marks[i].label?.text).toBe(i === 1 ? 'Face' : 'Edge');
    expect(a.marks[i].label?.at).not.toEqual(b.marks[i].label?.at);
  }
  expect(figureSvg(a, { ink: '#111', quiet: '#222' })).toContain('Face</text>');
});

it('recomputes section measurements after a resize and respects a typed label', () => {
  const mark: SolidMark = {
    at: { bearing: 0, part: 0, t: 0.5, tilt: 0 },
    id: 'cut',
    measure: 'diameter',
    on: made('cylinder'),
    shaded: false,
    type: 'section',
  };
  const large = stack({ h: 5, kind: 'cylinder', r: 4 });
  expect(
    draw(cylinder, DEFAULT_TURN, 'shown', [mark]).marks[0].label?.text
  ).toBe('d = 5 cm');
  const fig = cardFigure(large, VIEWS.front, 'hidden', [mark], 240, 180);
  expect(fig.marks[0].label?.text).toBe('d = 8 cm');
  expect(figureSvg(fig, { ink: '#111', quiet: '#555' })).toContain('d = 8 cm');
  const area = { ...mark, measure: 'area' as const };
  expect(draw(large, DEFAULT_TURN, 'shown', [area]).marks[0].label?.text).toBe(
    'A = 50.27 cm²'
  );
  expect(
    draw(large, DEFAULT_TURN, 'shown', [{ ...area, text: 'S' }]).marks[0].label
      ?.text
  ).toBe('S');
});

it('measures a pyramid section against its selected base after rotation', () => {
  const mark: SolidMark = {
    at: [0, 1, 2, 3].map((i) => ({ edge: [i, 4], part: 0, t: 0.4 })),
    id: 'p',
    measure: 'area',
    on: made('pyramid'),
    type: 'sectionLabel',
  };
  expect(draw(pyramid, VIEWS.front, 'shown', [mark]).marks[0].label?.text).toBe(
    'A = 9 cm²'
  );
  const distance = draw(pyramid, DEFAULT_TURN, 'hidden', [
    { ...mark, base: 0, measure: 'distance' },
  ]).marks[0];
  expect(distance.label?.text).toBe('h = 2.4 cm');
  expect(distance.lines?.[0].style).toBe('dashed');
});

it('fills the projected section behind the mesh and bounds its polygon', () => {
  const p = project(cuboid, DEFAULT_TURN, FRAME, 'ball', 0);
  const ids = [0, 2, 6, 4];
  const mark: SolidMark = {
    at: ids.map((corner) => ({ corner, part: 0 })),
    id: 'shade',
    on: made('cuboid'),
    type: 'shade',
  };
  expect(isSolidMark(mark, isId)).toBe(true);
  expect(isSolidMark({ ...mark, at: mark.at.slice(0, 2) }, isId)).toBe(false);
  expect(
    isSolidMark({ ...mark, at: [...mark.at, ...mark.at, mark.at[0]] }, isId)
  ).toBe(false);
  const fig = figureOf(p, 'dashed', [mark]);
  expect(fig.marks[0].shade).toEqual(ids.map((i) => p.points[i]));
  const svg = figureSvg(fig, { ink: '#111', quiet: '#555' });
  expect(svg).toContain('fill-opacity="0.22"');
  expect(svg.indexOf('fill-opacity')).toBeLessThan(svg.indexOf('stroke-width'));
});

it('sets dimensions off a solid with extension lines and a gap for the text', () => {
  const form = stack(NEW_PARTS.cuboid);
  const mark: SolidMark = {
    at: { edge: [0, 1], part: 0 },
    dimension: 2,
    id: 'width',
    on: made('cuboid'),
    text: '6 cm',
    type: 'length',
  };
  const edge = cardFigure(form, VIEWS.front, 'shown', [mark], 300, 250)
    .marks[0];
  expect(edge.label?.at).toEqual([150, 206]);
  const raised = cardFigure(
    form,
    VIEWS.front,
    'shown',
    [{ ...mark, labelOffset: [16, -20] }],
    300,
    250
  ).marks[0];
  expect(raised.label?.at).toEqual([166, 186]);
  expect(raised.lines).toHaveLength(3);
  expect(edge.lines?.map((l) => l.line)).toEqual([
    [
      [60, 188],
      [60, 210],
    ],
    [
      [240, 188],
      [240, 210],
    ],
    [
      [60, 206],
      [126, 206],
    ],
    [
      [174, 206],
      [240, 206],
    ],
  ]);
  expect(edge.chevrons?.map((c) => c[1])).toEqual([
    [60, 206],
    [240, 206],
  ]);
  expect(
    cardFigure(
      form,
      VIEWS.front,
      'shown',
      [{ ...mark, dimension: -2 }],
      300,
      250
    ).marks[0].label?.at
  ).toEqual([150, 134]);
  for (const level of [-3, -2, -1, 1, 2, 3])
    expect(isSolidMark({ ...mark, dimension: level }, isId)).toBe(true);
  for (const level of [0, 4, 1.5, '2'])
    expect(isSolidMark({ ...mark, dimension: level }, isId)).toBe(false);
});

it('dimensions round outlines and added segments, using their full span', () => {
  const segment: SolidMark = {
    from: { corner: 0, part: 0 },
    id: 's',
    on: made('cuboid'),
    to: { corner: 6, part: 0 },
    type: 'segment',
  };
  const label: SolidMark = {
    at: { segment: 's' },
    dimension: 1,
    id: 'd',
    on: segment.on,
    text: 'd',
    type: 'length',
  };
  const figure = cardFigure(
    stack(NEW_PARTS.cuboid),
    DEFAULT_TURN,
    'dashed',
    [segment, label],
    360,
    300
  );
  expect(figure.marks.find((m) => m.id === 'd')?.chevrons).toHaveLength(2);
  const height = cardFigure(
    stack(NEW_PARTS.cylinder),
    VIEWS.front,
    'dashed',
    [{ ...label, at: { part: 0, side: 'left' }, on: made('cylinder') }],
    360,
    300
  );
  expect(height.marks[0].chevrons).toHaveLength(2);
});

it('draws the arms of a face angle whole in a notch of a custom solid that faces the viewer', () => {
  // An L-shaped prism: its two notch faces meet along the inner edge.
  const foot: [number, number][] = [
    [0, 0],
    [3, 0],
    [3, -1],
    [1, -1],
    [1, -3],
    [0, -3],
  ];
  const form: SolidForm = [
    {
      faces: [
        [0, 1, 2, 3],
        [0, 3, 4, 5],
        [6, 7, 8, 9],
        [6, 9, 10, 11],
        [0, 1, 7, 6],
        [1, 2, 8, 7],
        [2, 3, 9, 8],
        [3, 4, 10, 9],
        [4, 5, 11, 10],
        [5, 0, 6, 11],
      ],
      id: 's',
      kind: 'surface',
      vertices: [
        ...foot.map(([x, z]): [number, number, number] => [x, 0, z]),
        ...foot.map(([x, z]): [number, number, number] => [x, 2, z]),
      ],
    },
  ];
  const figure = cardFigure(
    form,
    { pitch: 25, yaw: -140 },
    'dashed',
    [
      {
        faces: [
          { face: 6, part: 0 },
          { face: 7, part: 0 },
        ],
        id: 'a',
        on: [{ id: 's', kind: 'surface' }],
        text: 'θ',
        type: 'faceAngle',
      },
    ],
    300,
    250
  );
  expect(figure.marks[0].lines?.map(({ style }) => style)).toEqual([
    'solid',
    'solid',
  ]);
});

it('keeps the front true, recedes half a unit, and reverses oblique face picks', () => {
  const t = VIEWS.oblique;
  const [x, y] = turned([0, 0, -1], t);
  expect(x).toBeCloseTo(Math.SQRT1_2 / 2);
  expect(y).toBeCloseTo(x);
  expect(turned([3, 2, 0], t).slice(0, 2)).toEqual([3, 2]);
  for (const turn of [
    t,
    { ...t, depthAngle: 135, pitch: 21, yaw: 43 },
    VIEWS.iso,
  ]) {
    const p = projected(cuboid, turn);
    const q = p.solid.vertices[0];
    const hit = p.toPlane(p.onScreen(q), q, [0, 0, 1]);
    q.forEach((v, i) => {
      expect(hit?.[i]).toBeCloseTo(v, 9);
      expect(unturned(turned(q, turn), turn)[i]).toBeCloseTo(v, 9);
    });
  }
  for (const d of [0, 1, 2]) {
    const [u, v] = turned([+(d === 0), +(d === 1), +(d === 2)], VIEWS.iso);
    expect(Math.hypot(u, v)).toBeCloseTo(Math.sqrt(2 / 3), 9);
  }
  const sphere = draw(stack(NEW_PARTS.sphere), t);
  expect(sphere.edges.some((line) => line.length === 73)).toBe(true);
});

it('chains true 3D intersections in any order and restores missing dependencies', () => {
  const on = made('cuboid');
  const corner = (corner: number) => ({ corner, part: 0 });
  const cross = { other: 'BH', part: 0, segment: 'AG' };
  const line = (id: string, from: PointRef, to: PointRef): SolidMark => ({
    from,
    id,
    on,
    to,
    type: 'segment',
  });
  const point = (id: string, at: PointRef): SolidMark => ({
    at,
    id,
    on,
    text: id,
    type: 'point',
  });
  const marks = [
    point('N', { part: 0, segment: 'CM', t: 0.5 }),
    point('M', cross),
    point('F', { part: 0, plane: 1, segment: 'CM' }),
    line('CM', corner(2), cross),
    line('AG', corner(0), corner(6)),
    line('BH', corner(1), corner(7)),
  ];
  for (const mark of marks) expect(isSolidMark(mark, isId)).toBe(true);
  const p = projected(cuboid, VIEWS.oblique);
  const broken = figureOf(p, 'dashed', [
    ...marks.slice(0, -1),
    line('BH', corner(1), corner(3)),
  ]);
  expect(marked(broken, 'N')).toBeUndefined();
  // What Remove undefined constructions takes: everything hanging off the
  // crossing, and a length on the segment through it.
  expect(
    undefinedMarks(cuboid, [
      ...marks.slice(0, -1),
      line('BH', corner(1), corner(3)),
      { at: { segment: 'CM' }, id: 'l', on, text: 'CM', type: 'length' },
    ])
  ).toEqual(new Set(['N', 'M', 'F', 'CM', 'l']));
  expect(undefinedMarks(cuboid, marks).size).toBe(0);
  const f = figureOf(p, 'dashed', marks);
  expect(marked(f, 'M')?.dot).toEqual(p.centre);
  const c = pointOf(p.solid, corner(2))!;
  expect(marked(f, 'N')?.dot).toEqual(p.onScreen(mul(c, 0.5)));
  expect(marked(f, 'F')?.dot).toEqual(p.onScreen(mul(c, -1)));
  // A segment ending at the crossing has a length, for Add dimension.
  expect(segmentLength(cuboid, marks, 'CM')).toBeCloseTo(length3(c));
  const cycle = figureOf(p, 'dashed', [
    line('loop', corner(0), { part: 0, segment: 'loop', t: 0.5 }),
  ]);
  expect(cycle.marks).toEqual([]);
});
