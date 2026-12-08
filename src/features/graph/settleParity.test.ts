import { readFileSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { expect, it } from 'vitest';
import { regularPolygon } from '@/features/blocksuite/polygonShape';
import {
  type MarkedShape,
  type MarksFrame,
  markCorners,
  markOfGraph,
  marksToGraph,
  markTypeOf,
  outlineElement,
  outlineOf,
  placeAt,
  readyPlaces,
  type ShapeMark,
  takesMarks,
} from '@/features/blocksuite/shapeMarks';
import type { GraphElement, PointRule, Vec } from './model';
import { settle } from './rules';

/* Ruled points settled the same in the browser and in collab's board writer
 * (Epo 2026-12-07, Q2 A): this file builds the cases and settles them as the
 * editor does; `settle-cases.json` pins the answers, which collab's
 * `board_agent::settle` tests read too. `CAPY_WRITE_SETTLE_CASES=1` writes
 * the file again after a change to either side's rules. */
const FIXTURE = new URL(
  '../../../collaboration-rs/crates/server/fixtures/settle-cases.json',
  import.meta.url
);

type Point = Extract<GraphElement, { type: 'point' }>;
const point = (id: string, coords: Vec, rule?: PointRule): Point => ({
  coords,
  id,
  type: 'point',
  ...(rule && { rule }),
});

/** The planes of rules.test.ts: a midpoint, crossings, a length and an angle
 * kept, a rule whose element went, an arc narrowed, a ruled corner's side. */
const PLANES: { elements: GraphElement[]; name: string }[] = [
  {
    elements: [
      point('A', [0, 0]),
      point('B', [8, 0]),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
      { center: 'A', id: 'c', radius: 2, type: 'circle' },
      point('M', [2, 0], { kind: 'on', of: 'AB', t: 0.5 }),
      point('X', [2, 0], { kind: 'cross', of: ['AB', 'c'] }),
    ],
    name: 'midpoint and crossing',
  },
  {
    elements: [
      point('A', [0, 0]),
      point('B', [4, 0]),
      point('C', [0, 3]),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
      { id: 'right', points: ['B', 'A', 'C'], type: 'angle' },
      point('E', [0, 0], { from: 'C', kind: 'equal', of: ['A', 'B'], turn: 0 }),
      point('F', [0, 0], {
        at: 'B',
        far: 2,
        from: 'A',
        kind: 'angle',
        of: 'right',
      }),
    ],
    name: 'equal length and angle',
  },
  {
    elements: [
      point('A', [0, 0]),
      point('M', [1, 1], { kind: 'on', of: 'gone', t: 0.5 }),
    ],
    name: 'element gone',
  },
  {
    elements: [
      point('A', [3, 0]),
      point('B', [8, 0]),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
      point('K', [4, 0]),
      { center: 'K', id: 'k', radius: 2, type: 'circle' },
      point('X', [6, 0], { kind: 'cross', of: ['AB', 'k'] }),
      point('Y', [2, 0], { kind: 'cross', of: ['AB', 'k'] }),
    ],
    name: 'crossing past an end',
  },
  {
    elements: [
      point('O', [0, 0]),
      point('S', [2, 0]),
      point('E', [Math.sqrt(3), 1]),
      { center: 'O', id: 'arc', points: ['S', 'E'], type: 'arc' },
      point('P', [1, 1], { kind: 'on', of: 'arc', t: 45 }),
    ],
    name: 'arc narrowed',
  },
  {
    elements: [
      point('A', [0, 0]),
      point('B', [4, 0]),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
      point('D', [0, 0], { kind: 'on', of: 'AB', t: 1 }),
      { id: 'AD', points: ['A', 'D'], type: 'segment' },
      point('E', [0, 0], { kind: 'on', of: 'AD', t: 0.5 }),
    ],
    name: 'chain',
  },
];

/** A seeded generator (mulberry32), so the cases are the same each run. */
function generator(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d_2b_79_f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Planes with every rule kind over every track kind, at random places. */
function generated(count: number) {
  const random = generator(20_261_207);
  const pick = (lo: number, hi: number) =>
    Math.round((lo + (hi - lo) * random()) * 100) / 100;
  const at = (): Vec => [pick(-8, 8), pick(-8, 8)];
  return Array.from({ length: count }, (_, i) => {
    const angle: PointRule = {
      at: 'D',
      far: pick(0.5, 5),
      from: 'C',
      kind: 'angle',
      of: 'ang',
      ...(i % 2 === 0 && { clockwise: true }),
    };
    const rules: [string, PointRule][] = [
      ['on1', { kind: 'on', of: 'AB', t: pick(-0.5, 1.5) }],
      ['on2', { kind: 'on', of: 'tri', t: pick(-1, 4) }],
      ['on3', { kind: 'on', of: 'c', t: pick(-90, 400) }],
      ['on4', { kind: 'on', of: 'arc', t: pick(0, 360) }],
      ['on5', { kind: 'on', of: 'CD', t: pick(-2, 2) }],
      ['x1', { kind: 'cross', of: ['AB', 'CD'] }],
      ['x2', { kind: 'cross', of: ['CD', 'c'] }],
      ['x3', { kind: 'cross', of: ['c', 'k'] }],
      ['x4', { kind: 'cross', of: ['tri', 'k'] }],
      ['x5', { kind: 'cross', of: ['arc', 'CD'] }],
      ['t0', { from: 'D', kind: 'touch', of: 'c', pick: 0 }],
      ['t1', { from: 'A', kind: 'touch', of: 'k', pick: 1 }],
      ['eq', { from: 'C', kind: 'equal', of: ['A', 'B'], turn: pick(0, 360) }],
      ['an', angle],
      ['ch', { kind: 'on', of: 'link', t: pick(0, 1) }],
    ];
    const elements: GraphElement[] = [
      ...['A', 'B', 'C', 'D', 'O', 'S', 'E', 'K'].map((id) => point(id, at())),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
      { id: 'CD', points: ['C', 'D'], type: 'line' },
      { id: 'tri', points: ['A', 'B', 'C'], type: 'polygon' },
      { center: 'O', id: 'c', radius: pick(1, 6), type: 'circle' },
      { center: 'K', id: 'k', radius: pick(1, 6), type: 'circle' },
      {
        center: 'O',
        id: 'arc',
        points: ['S', 'E'],
        type: i % 2 ? 'arc' : 'sector',
        ...(i % 3 === 0 && { clockwise: true }),
      },
      {
        id: 'ang',
        points: ['B', 'A', 'C'],
        type: 'angle',
        ...(i % 4 === 0 && { reflex: true }),
      },
      { id: 'link', points: ['on1', 'eq'], type: 'segment' },
      ...rules.map(([id, rule]) => point(id, at(), rule)),
    ];
    return { elements, name: `generated ${i + 1}` };
  });
}

type ShapeCase = {
  marks: ShapeMark[];
  name: string;
  shape: {
    corners?: Vec[];
    from?: MarkedShape;
    h: number;
    marksFrame?: MarksFrame;
    radius?: number;
    shapeType: MarkedShape;
    strokeWidth: number;
    w: number;
  };
};

const hexagon = regularPolygon(6);

/** Shapes' figures as agents write them: rough places for ruled points.
 * None names a missing mark or rules a ready-made corner: the writer refuses
 * those where settling would drop the rule. */
const SHAPES: ShapeCase[] = [
  {
    marks: [
      { at: 2, id: 'triangle-2', name: 'C', shape: 'triangle', type: 'point' },
      { at: 0.5, id: 'M', name: 'M', shape: 'triangle', type: 'point' },
      {
        id: 'CM',
        points: ['triangle-2', 'M'],
        shape: 'triangle',
        type: 'segment',
      },
      {
        at: [0.3, 0.3],
        id: 'P',
        name: 'P',
        rule: { kind: 'on', of: 'CM', t: 0.5 },
        shape: 'triangle',
        type: 'point',
      },
      {
        at: [0.1, 0.1],
        id: 'Q',
        rule: { kind: 'on', of: 'triangle-outline', t: 1.25 },
        shape: 'triangle',
        type: 'point',
      },
    ],
    name: 'triangle cevian midpoint',
    shape: { h: 84, shapeType: 'triangle', strokeWidth: 4, w: 104 },
  },
  {
    marks: [
      { at: [1.2, 0.2], id: 'E', name: 'E', shape: 'ellipse', type: 'point' },
      {
        at: [0, 0],
        id: 'T',
        rule: { from: 'E', kind: 'touch', of: 'ellipse-outline', pick: 0 },
        shape: 'ellipse',
        type: 'point',
      },
      {
        at: [0, 0],
        id: 'U',
        rule: { from: 'E', kind: 'touch', of: 'ellipse-outline', pick: 1 },
        shape: 'ellipse',
        type: 'point',
      },
      { id: 'ET', points: ['E', 'T'], shape: 'ellipse', type: 'segment' },
      { at: 30, id: 'A', shape: 'ellipse', type: 'point' },
      {
        center: 'ellipse-o',
        id: 'r',
        radius: 0.25,
        shape: 'ellipse',
        type: 'circle',
      },
      {
        at: [0.5, 0.5],
        id: 'V',
        rule: { kind: 'on', of: 'r', t: 45 },
        shape: 'ellipse',
        type: 'point',
      },
      {
        at: [0, 0],
        id: 'W',
        rule: { kind: 'cross', of: ['ET', 'r'] },
        shape: 'ellipse',
        type: 'point',
      },
    ],
    name: 'circle tangents',
    shape: { h: 84, shapeType: 'ellipse', strokeWidth: 4, w: 124 },
  },
  {
    marks: [
      { at: 0, id: 'polygon-0', name: 'A', shape: 'polygon', type: 'point' },
      {
        id: 'd1',
        points: ['polygon-0', 'polygon-3'],
        shape: 'polygon',
        type: 'segment',
      },
      {
        id: 'd2',
        points: ['polygon-1', 'polygon-4'],
        shape: 'polygon',
        type: 'segment',
      },
      {
        at: [0.2, 0.2],
        id: 'P',
        name: 'P',
        rule: { kind: 'cross', of: ['d1', 'd2'] },
        shape: 'polygon',
        type: 'point',
      },
    ],
    name: 'regular hexagon diagonals',
    shape: {
      corners: hexagon.corners,
      h: hexagon.size[1],
      shapeType: 'polygon',
      strokeWidth: 4,
      w: hexagon.size[0],
    },
  },
  {
    marks: [
      { at: 1.5, id: 'N', shape: 'triangle', type: 'point' },
      {
        at: [0.05, 0.4],
        id: 'G',
        rule: {
          from: 'triangle-2',
          kind: 'equal',
          of: ['triangle-0', 'triangle-1'],
          turn: 200,
        },
        shape: 'triangle',
        type: 'point',
      },
      {
        id: 'ang',
        points: ['triangle-1', 'triangle-0', 'triangle-2'],
        shape: 'triangle',
        type: 'angle',
      },
      {
        at: [0, 0],
        id: 'H',
        rule: {
          at: 'triangle-1',
          clockwise: true,
          far: 30,
          from: 'triangle-0',
          kind: 'angle',
          of: 'ang',
        },
        shape: 'triangle',
        type: 'point',
      },
      {
        at: [0.2, 0.2],
        id: 'R',
        rule: { kind: 'on', of: 'gone', t: 0.5 },
        shape: 'rect',
        type: 'point',
      },
    ],
    name: 'dragged triangle on its marks frame',
    shape: {
      corners: [
        [0, 1],
        [1, 0.8],
        [0.4, 0],
      ],
      from: 'triangle',
      h: 110,
      marksFrame: [0.1, -0.05, 1.2, 0.9],
      shapeType: 'polygon',
      strokeWidth: 2,
      w: 150,
    },
  },
  {
    marks: [
      {
        at: [0.4, 0.4],
        id: 'P',
        rule: { kind: 'on', of: 'rect-outline', t: 0.5 },
        shape: 'rect',
        type: 'point',
      },
    ],
    name: 'rounded rectangle takes no marks',
    shape: { h: 100, radius: 8, shapeType: 'rect', strokeWidth: 4, w: 100 },
  },
];

/** A shape's marks after the editor settles them: its marks on its type and
 * its ready-made points as the editor holds them (`editedElements`), settled
 * with its outline first (`tools.ts` `settled`), each that changed stored as
 * `markOfGraph` stores it (`graphWriter` writes only those). */
function settleShape({ marks, shape }: ShapeCase): ShapeMark[] {
  if (!takesMarks({ radius: shape.radius ?? 0, shapeType: shape.shapeType }))
    return marks;
  const outline = outlineOf(shape);
  const type = markTypeOf(shape);
  const kept = new Set(marks.map(({ id }) => id));
  const ready = readyPlaces(
    type,
    markCorners(shape.shapeType, shape.corners).length
  );
  const isReady = (id: string) => ready.some((each) => each.id === id);
  const elements: GraphElement[] = [
    ...ready.flatMap(({ at, id }): GraphElement[] => {
      const coords = placeAt(outline, at);
      return kept.has(id) || !coords ? [] : [point(id, coords)];
    }),
    ...marksToGraph(marks, type, outline).filter(
      ({ id }) => kept.has(id) || !isReady(id)
    ),
  ];
  const settled = settle([outlineElement(type, outline), ...elements]).slice(1);
  return marks.map((mark) => {
    const at = elements.findIndex(({ id }) => id === mark.id);
    if (at < 0 || isDeepStrictEqual(elements[at], settled[at])) return mark;
    return markOfGraph(settled[at], type, outline) ?? mark;
  });
}

/** What settling changed in a list, by id, as it comes out. */
const moved = <E extends { id: string }>(before: E[], after: E[]) =>
  after.filter((each, i) => !isDeepStrictEqual(each, before[i]));

function build() {
  return {
    about:
      "Ruled points settled as the editor settles them (src/features/graph/settleParity.test.ts writes this with CAPY_WRITE_SETTLE_CASES=1); collab's board_agent::settle tests read it. `moved` holds what settling changed, by id.",
    planes: [...PLANES, ...generated(24)].map(({ elements, name }) => ({
      elements,
      moved: moved(elements, settle(elements)),
      name,
    })),
    shapes: SHAPES.map((each) => ({
      marks: each.marks,
      moved: moved(each.marks, settleShape(each)),
      name: each.name,
      shape: each.shape,
    })),
  };
}

/** The cases as JSON with each element on a line of its own. */
function written(cases: ReturnType<typeof build>) {
  const lines = (list: unknown[], indent: string) =>
    list.length
      ? `[\n${list.map((each) => indent + JSON.stringify(each)).join(',\n')}\n${indent.slice(2)}]`
      : '[]';
  const plane = ({ elements, moved, name }: (typeof cases.planes)[number]) =>
    `    {\n      "name": ${JSON.stringify(name)},\n      "elements": ${lines(elements, '        ')},\n      "moved": ${lines(moved, '        ')}\n    }`;
  const shape = ({
    marks,
    moved,
    name,
    shape,
  }: (typeof cases.shapes)[number]) =>
    `    {\n      "name": ${JSON.stringify(name)},\n      "shape": ${JSON.stringify(shape)},\n      "marks": ${lines(marks, '        ')},\n      "moved": ${lines(moved, '        ')}\n    }`;
  return `{\n  "about": ${JSON.stringify(cases.about)},\n  "planes": [\n${cases.planes.map(plane).join(',\n')}\n  ],\n  "shapes": [\n${cases.shapes.map(shape).join(',\n')}\n  ]\n}\n`;
}

it('pins every case as the editor settles it', () => {
  const cases = build();
  if (process.env.CAPY_WRITE_SETTLE_CASES === '1')
    writeFileSync(FIXTURE, written(cases));
  expect(JSON.parse(readFileSync(FIXTURE, 'utf8'))).toEqual(
    JSON.parse(JSON.stringify(cases))
  );
});

it('settles a cevian midpoint and an outline rule as places on the shape', () => {
  const [triangle] = SHAPES;
  const settled = settleShape(triangle);
  expect(settled.find(({ id }) => id === 'P')).toMatchObject({ at: [0, 0] });
  // A rule on the outline is stored as where it sits on it.
  expect(settled.find(({ id }) => id === 'Q')).toEqual({
    at: 1.25,
    id: 'Q',
    shape: 'triangle',
    type: 'point',
  });
});
