import { describe, expect, it } from 'vitest';
import { type CatchContext, catchAt } from './catching';
import type { GraphElement, Vec } from './model';
import { toScreen, viewOf } from './view';

type Point = Extract<GraphElement, { type: 'point' }>;
// 40 px a unit, (0, 10) at the top left.
const view = viewOf([0, 10, 10, 0], 400, 400);
const px = (x: number, y: number) => toScreen(view, [x, y]);
/** To a twentieth of a unit: a tenth of the half-unit grid step. */
const tenths = ([x, y]: Vec): Vec => [
  Math.round(x * 20) / 20,
  Math.round(y * 20) / 20,
];
const point = (id: string, coords: Vec): Point => ({
  coords,
  id,
  name: id,
  type: 'point',
});
const A = point('A', [1, 1]);
const B = point('B', [5, 1]);
const AB: GraphElement = { id: 'AB', points: ['A', 'B'], type: 'segment' };
const context = (
  elements: GraphElement[],
  extra: Partial<CatchContext> = {}
): CatchContext => ({
  arc: null,
  base: (screen) => [screen[0] / 40, 10 - screen[1] / 40],
  before: null,
  elements,
  exclude: new Set(),
  free: false,
  fresh: [],
  from: null,
  gridStep: 0,
  sides: [],
  tenths,
  typed: null,
  view,
  ...extra,
});
/** Lands on the half-unit grid, as the editor's tools do at 40 px a unit. */
const onGrid = (screen: Vec): Vec => [
  Math.round(screen[0] / 20) / 2,
  10 - Math.round(screen[1] / 20) / 2,
];
const turnOf = (caught: { guides: { kind: string }[] }) =>
  caught.guides.find((guide) => guide.kind === 'turn') as
    | { degrees: number; right: boolean }
    | undefined;

describe('catching (Epo 2026-12-06, board 11)', () => {
  it('lands on a point within reach', () => {
    const [x, y] = px(1, 1);
    expect(catchAt([x + 6, y], context([A, B, AB])).point).toBe(A);
  });

  it("catches a side's middle, and where two cross, with the rule that keeps it", () => {
    const [x, y] = px(3, 1);
    expect(catchAt([x + 3, y - 3], context([A, B, AB]))).toMatchObject({
      coords: [3, 1],
      rule: { kind: 'on', of: 'AB', t: 0.5 },
      tag: 'midpoint of AB',
    });
    const circle: GraphElement = {
      center: 'A',
      id: 'c',
      radius: 1,
      type: 'circle',
    };
    const [cx, cy] = px(2, 1);
    expect(catchAt([cx + 2, cy], context([A, B, AB, circle]))).toMatchObject({
      coords: [2, 1],
      rule: { kind: 'cross', of: ['AB', 'c'] },
      tag: 'crossing',
    });
  });

  it('catches on a side, lighting it', () => {
    const [x, y] = px(4, 1);
    const caught = catchAt([x, y + 5], context([A, B, AB]));
    expect(caught).toMatchObject({
      coords: [4, 1],
      rule: { kind: 'on', of: 'AB', t: 0.75 },
      tag: 'on AB',
    });
    expect(caught.guides).toContainEqual({ id: 'AB', kind: 'lit' });
  });

  it('reads the angle from the side before, catching every 15° and squaring 90°', () => {
    // From B, after the side AB: the pointer 3° off a right angle.
    const turn = (90 - 3) * (Math.PI / 180);
    const at: Vec = [5 - 2 * Math.cos(turn), 1 + 2 * Math.sin(turn)];
    const caught = catchAt(
      px(...at),
      context([A, B, AB], { before: A, from: B })
    );
    expect(caught.coords[0]).toBeCloseTo(5);
    expect(caught.coords[1]).toBeCloseTo(3);
    expect(turnOf(caught)).toMatchObject({ degrees: 90, right: true });
  });

  it('puts a typed angle exactly, wherever the pointer is', () => {
    const caught = catchAt(px(3, 4), context([A], { from: A, typed: '30' }));
    const [x, y] = caught.coords;
    expect(Math.atan2(y - 1, x - 1) / (Math.PI / 180)).toBeCloseTo(30);
    expect(turnOf(caught)).toMatchObject({ degrees: 30 });
  });

  it('puts a typed angle on its ray at the pointer, over a side in reach', () => {
    const C = point('C', [1, 5]);
    const D = point('D', [5, 5]);
    const CD: GraphElement = { id: 'CD', points: ['C', 'D'], type: 'segment' };
    // On CD's middle, 2 right and 4 up from A.
    const caught = catchAt(
      px(3, 5),
      context([A, C, D, CD], { from: A, typed: '30' })
    );
    expect(caught).toMatchObject({ point: null, rule: null, tag: null });
    const [x, y] = caught.coords;
    expect(Math.atan2(y - 1, x - 1) / (Math.PI / 180)).toBeCloseTo(30, 2);
    expect(Math.hypot(x - 1, y - 1)).toBeCloseTo(Math.hypot(2, 4), 3);
  });

  it('lands on a grid point in reach rather than a guide, and keeps a guide to tenths', () => {
    const below = point('P', [4, 0]);
    const [x, y] = px(4, 3);
    // The half-unit grid drawn 20 px apart reaches 5 px: 3.6 px off (4, 3),
    // lined up with P, lands on the grid point.
    const drawn = { base: onGrid, gridStep: 20 };
    expect(catchAt([x + 2, y + 3], context([below], drawn))).toMatchObject({
      coords: [4, 3],
      guides: [],
    });
    // Further from the grid: lined up with P, its free y to a twentieth.
    const lined = catchAt(
      [px(4, 3.27)[0] + 2, px(4, 3.27)[1]],
      context([below], drawn)
    );
    expect(lined.coords).toEqual([4, 3.25]);
    expect(lined.guides).toMatchObject([{ kind: 'dotted' }]);
  });

  it('leaves the guides to win near a grid point not drawn, or a quarter of its step away', () => {
    const below = point('P', [4, 0]);
    const [x, y] = px(4, 3);
    // 3.6 px off (4, 3): a grid 12 px apart reaches 3 px, a hidden one none.
    for (const gridStep of [0, 12]) {
      const caught = catchAt(
        [x + 2, y + 3],
        context([below], { base: onGrid, gridStep })
      );
      expect(caught.coords[0]).toBe(4);
      expect(caught.guides).toMatchObject([{ kind: 'dotted' }]);
    }
  });

  it('lines a side up parallel to another, and as long as it', () => {
    const C = point('C', [1, 5]);
    // Level with C, a little off: parallel to AB (no 0° step to take it).
    const parallel = catchAt(
      [px(3.3, 5)[0], px(3.3, 5)[1] - 2],
      context([A, B, AB, C], { from: C })
    );
    expect(parallel).toMatchObject({ coords: [3.3, 5], tag: 'parallel to AB' });
    // Four units out from C, at 40°: as long as AB.
    const turn = 40 * (Math.PI / 180);
    const equal = catchAt(
      px(1 + 4.05 * Math.cos(turn), 5 + 4.05 * Math.sin(turn)),
      context([A, B, AB, C], { from: C })
    );
    expect(equal.rule).toMatchObject({
      from: 'C',
      kind: 'equal',
      of: ['A', 'B'],
    });
    expect(equal.tag).toBe('= AB');
  });

  it('works out perpendicular in plane units where x and y scales differ', () => {
    // 40 px a unit across, 20 up.
    const squashed = viewOf([0, 10, 10, 0], 400, 200);
    const C = point('C', [5, 5]);
    const slant: GraphElement[] = [
      A,
      point('B', [4, 2]),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
      C,
    ];
    // (5.8, 2.6) is C + 0.8 × (1, −3), square to AB's (3, 1).
    const [x, y] = toScreen(squashed, [5.8, 2.6]);
    const caught = catchAt(
      [x + 1, y],
      context(slant, { from: C, view: squashed })
    );
    expect(caught.tag).toBe('perpendicular to AB');
    expect(caught.coords[0]).toBeCloseTo(5.8, 1);
    expect(caught.coords[1]).toBeCloseTo(2.6, 1);
  });

  it('catches a length equal to a side through the point followed, or one being built', () => {
    // From B after AB, 4.03 out at 107°: as long as AB, 1.2 px off.
    const turn = 107 * (Math.PI / 180);
    const at = px(5 + 4.03 * Math.cos(turn), 1 + 4.03 * Math.sin(turn));
    const equal = { from: 'B', kind: 'equal', of: ['A', 'B'] };
    expect(
      catchAt(at, context([A, B, AB], { before: A, from: B }))
    ).toMatchObject({ rule: equal, tag: '= AB' });
    expect(
      catchAt(
        at,
        context([], { before: A, fresh: [A, B], from: B, sides: [['A', 'B']] })
      )
    ).toMatchObject({ rule: equal, tag: '= AB' });
  });

  it('gives a length hint only for a side with both ends labelled (Epo 2026-12-07)', () => {
    // From E: AB is 4 long, CD 3 with D unnamed; the pointer at 40°.
    const E = point('E', [1, 5]);
    const C = point('C', [6, 8]);
    const CD: GraphElement = { id: 'CD', points: ['C', 'D'], type: 'segment' };
    const turn = 40 * (Math.PI / 180);
    // D unnamed, then named but hidden.
    for (const D of [
      { coords: [9, 8], id: 'D', type: 'point' },
      { ...point('D', [9, 8]), hidden: true },
    ] satisfies Point[]) {
      const out = (r: number) =>
        catchAt(
          px(1 + r * Math.cos(turn), 5 + r * Math.sin(turn)),
          context([A, B, AB, C, D, CD, E], { from: E })
        );
      expect(out(4.03).tag).toBe('= AB');
      expect(out(3.03).tag).toBeNull();
    }
  });

  it('keeps one hint among sides of the same length, the first listed', () => {
    // CD is longer than AB by a hundred-thousandth: one place on screen.
    const C = point('C', [1, 8]);
    const D = point('D', [5.000_01, 8]);
    const CD: GraphElement = { id: 'CD', points: ['C', 'D'], type: 'segment' };
    const E = point('E', [1, 4]);
    const turn = 40 * (Math.PI / 180);
    for (const r of [3.97, 4.03])
      expect(
        catchAt(
          px(1 + r * Math.cos(turn), 4 + r * Math.sin(turn)),
          context([A, B, AB, C, D, CD, E], { from: E })
        ).tag
      ).toBe('= AB');
  });

  it('puts hints on what the point followed belongs to first', () => {
    // From E, an end of EF (3 long); GH, 3.1 long, is nearer the pointer.
    const E = point('E', [2, 5]);
    const F = point('F', [2, 8]);
    const EF: GraphElement = { id: 'EF', points: ['E', 'F'], type: 'segment' };
    const G = point('G', [6, 1]);
    const H = point('H', [9.1, 1]);
    const GH: GraphElement = { id: 'GH', points: ['G', 'H'], type: 'segment' };
    const turn = 40 * (Math.PI / 180);
    const at = px(2 + 3.09 * Math.cos(turn), 5 + 3.09 * Math.sin(turn));
    expect(
      catchAt(at, context([E, F, EF, G, H, GH], { from: E }))
    ).toMatchObject({ rule: { kind: 'equal', of: ['E', 'F'] }, tag: '= EF' });
  });

  it('lines up with a point of what the point followed belongs to before a nearer hint on another figure', () => {
    // From B after AB: 4 px off straight above A, 0.4 px off as long as CD.
    const C = point('C', [5, 9]);
    const D = point('D', [9.93, 9]);
    const CD: GraphElement = { id: 'CD', points: ['C', 'D'], type: 'segment' };
    const caught = catchAt(
      px(1.1, 4),
      context([A, B, AB, C, D, CD], { before: A, from: B })
    );
    expect(caught.coords[0]).toBe(1);
    expect(caught.guides.some(({ kind }) => kind === 'dotted')).toBe(true);
  });

  it("lights only the polygon's side a catch names", () => {
    const C = point('C', [5, 5]);
    const ABC: GraphElement = {
      id: 'ABC',
      points: ['A', 'B', 'C'],
      type: 'polygon',
    };
    const [x, y] = px(5, 2);
    const caught = catchAt([x + 4, y], context([A, B, C, ABC]));
    expect(caught.tag).toBe('on BC');
    expect(caught.guides).toContainEqual({ id: 'ABC', kind: 'lit', side: 1 });
  });

  it('skips the dragged point: neither landing on it nor lining up with it', () => {
    const P = point('P', [3, 4]);
    const dragged = { exclude: new Set(['P']) };
    const [x, y] = px(3, 4);
    expect(catchAt([x + 3, y], context([P], dragged))).toMatchObject({
      guides: [],
      point: null,
    });
    const [ax, ay] = px(3, 6);
    expect(catchAt([ax + 2, ay], context([P], dragged)).guides).toEqual([]);
  });

  it("reads an arc's sweep counterclockwise, turning the negative way on screen", () => {
    const caught = catchAt(
      px(5, 7.3),
      context([point('O', [5, 5]), point('S', [7, 5])], {
        arc: { centre: [5, 5], start: [7, 5] },
        from: point('O', [5, 5]),
      })
    );
    const turn = caught.guides.find((guide) => guide.kind === 'turn');
    expect(turn).toMatchObject({ degrees: 90 });
    expect(turn?.kind === 'turn' && turn.sweep).toBeCloseTo(-Math.PI / 2);
  });

  it('catches nothing with Alt held', () => {
    const [x, y] = px(3, 1);
    expect(
      catchAt([x + 1, y], context([A, B, AB], { free: true }))
    ).toMatchObject({ point: null, rule: null, tag: null });
  });
});
