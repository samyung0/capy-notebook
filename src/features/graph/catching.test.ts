import { describe, expect, it } from 'vitest';
import { type CatchContext, catchAt } from './catching';
import type { GraphElement, Vec } from './model';
import { toScreen, viewOf } from './view';

type Point = Extract<GraphElement, { type: 'point' }>;
// 40 px a unit, (0, 10) at the top left.
const view = viewOf([0, 10, 10, 0], 400, 400);
const px = (x: number, y: number) => toScreen(view, [x, y]);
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
  typed: null,
  view,
  ...extra,
});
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
      rule: { kind: 'cross', of: ['AB', 'c'], pick: 0 },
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
      context([A, B, AB], { before: A.coords, from: B })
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

  it('catches nothing with Alt held', () => {
    const [x, y] = px(3, 1);
    expect(
      catchAt([x + 1, y], context([A, B, AB], { free: true }))
    ).toMatchObject({ point: null, rule: null, tag: null });
  });
});
