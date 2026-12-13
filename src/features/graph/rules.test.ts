import { describe, expect, it } from 'vitest';
import type { GraphElement, Vec } from './model';
import {
  crossings,
  nearestOn,
  pointOn,
  settle,
  slid,
  touchPoints,
  tracksOf,
} from './rules';

type Point = Extract<GraphElement, { type: 'point' }>;
const point = (id: string, coords: Vec, extra: Partial<Point> = {}): Point => ({
  coords,
  id,
  type: 'point',
  ...extra,
});
const at = (elements: GraphElement[]) =>
  new Map(
    elements.flatMap((element) =>
      element.type === 'point' ? [[element.id, element.coords] as const] : []
    )
  );
const coordsOf = (elements: GraphElement[], id: string) =>
  elements.find((element) => element.id === id && element.type === 'point') as
    | Point
    | undefined;

const corners = [point('A', [0, 0]), point('B', [4, 0]), point('C', [4, 3])];
const AB: GraphElement = { id: 'AB', points: ['A', 'B'], type: 'segment' };
const square: GraphElement = {
  id: 'sq',
  points: ['A', 'B', 'C'],
  type: 'polygon',
};
const circle: GraphElement = {
  center: 'A',
  id: 'c',
  radius: 2,
  type: 'circle',
};

describe('places on a track (Epo 2026-12-06, P3)', () => {
  it("reads a segment's share from its first point and a polygon's side by its number", () => {
    const where = at(corners);
    expect(pointOn(AB, 0.25, where)).toEqual([1, 0]);
    expect(pointOn(square, 1.5, where)).toEqual([4, 1.5]);
    expect(nearestOn(square, [5, 1.5], where)).toMatchObject({
      coords: [4, 1.5],
      d: 1,
      t: 1.5,
    });
  });

  it('reads a circle in degrees round its centre', () => {
    const where = at(corners);
    const top = pointOn(circle, 90, where) ?? [0, 0];
    expect(top[0]).toBeCloseTo(0);
    expect(top[1]).toBeCloseTo(2);
    expect(nearestOn(circle, [0, -5], where)?.t).toBeCloseTo(270);
  });

  it('finds where two cross, and where tangents from a point touch, counterclockwise first', () => {
    const where = at(corners);
    expect(crossings(tracksOf(AB, where), tracksOf(circle, where))).toEqual([
      [2, 0],
    ]);
    const [first, second] = touchPoints(circle, [4, 0], where);
    // Seen from (4, 0) the touching points sit at ±60° round the centre.
    expect(first[0]).toBeCloseTo(1);
    expect(first[1]).toBeCloseTo(Math.sqrt(3));
    expect(second[1]).toBeCloseTo(-Math.sqrt(3));
  });
});

describe('settle (P3–P5)', () => {
  it('keeps a point on a side as its corner moves, and a crossing where the two cross', () => {
    const elements: GraphElement[] = [
      point('A', [0, 0]),
      point('B', [8, 0]),
      AB,
      circle,
      point('M', [2, 0], { rule: { kind: 'on', of: 'AB', t: 0.5 } }),
      point('X', [2, 0], { rule: { kind: 'cross', of: ['AB', 'c'] } }),
    ];
    const next = settle(elements);
    expect(coordsOf(next, 'M')?.coords).toEqual([4, 0]);
    expect(coordsOf(next, 'X')?.coords).toEqual([2, 0]);
  });

  it('keeps a length equal to a side, and an angle equal to a marked one', () => {
    const elements: GraphElement[] = [
      point('A', [0, 0]),
      point('B', [4, 0]),
      point('C', [0, 3]),
      AB,
      { id: 'right', points: ['B', 'A', 'C'], type: 'angle' },
      point('E', [0, 0], {
        rule: { from: 'C', kind: 'equal', of: ['A', 'B'], turn: 0 },
      }),
      point('F', [0, 0], {
        rule: { at: 'B', far: 2, from: 'A', kind: 'angle', of: 'right' },
      }),
    ];
    const next = settle(elements);
    expect(coordsOf(next, 'E')?.coords).toEqual([4, 3]);
    // 90° counterclockwise from BA (pointing left) points down.
    expect(coordsOf(next, 'F')?.coords).toEqual([4, -2]);
  });

  it('frees a point whose element is gone, keeping it where it stands', () => {
    const next = settle([
      point('A', [0, 0]),
      point('M', [1, 1], { rule: { kind: 'on', of: 'gone', t: 0.5 } }),
    ]);
    expect(next[1]).toEqual(point('M', [1, 1]));
  });

  it('keeps a crossing on its own as the other goes, and leaves one whose crossing went past an end', () => {
    // AB crosses the circle round K at (2, 0) and (6, 0); A moves past (2, 0).
    const next = settle([
      point('A', [3, 0]),
      point('B', [8, 0]),
      AB,
      point('K', [4, 0]),
      { center: 'K', id: 'k', radius: 2, type: 'circle' },
      point('X', [6, 0], { rule: { kind: 'cross', of: ['AB', 'k'] } }),
      point('Y', [2, 0], { rule: { kind: 'cross', of: ['AB', 'k'] } }),
    ]);
    expect(coordsOf(next, 'X')?.coords).toEqual([6, 0]);
    expect(coordsOf(next, 'Y')?.coords).toEqual([2, 0]);
  });

  it('keeps a point on an arc within its sweep as an end moves', () => {
    const arc: GraphElement = {
      center: 'O',
      id: 'arc',
      points: ['S', 'E'],
      type: 'arc',
    };
    // The arc narrows from 90° to 30°: a point at 45° goes to its end.
    const next = settle([
      point('O', [0, 0]),
      point('S', [2, 0]),
      point('E', [Math.sqrt(3), 1]),
      arc,
      point('P', [1, 1], { rule: { kind: 'on', of: 'arc', t: 45 } }),
    ]);
    expect(coordsOf(next, 'P')?.coords).toEqual([1.7321, 1]);
  });

  it('follows a ruled corner with a point on its side', () => {
    const next = settle([
      point('A', [0, 0]),
      point('B', [4, 0]),
      AB,
      // D stands on AB's end, E halfway along AD.
      point('D', [0, 0], { rule: { kind: 'on', of: 'AB', t: 1 } }),
      { id: 'AD', points: ['A', 'D'], type: 'segment' },
      point('E', [0, 0], { rule: { kind: 'on', of: 'AD', t: 0.5 } }),
    ]);
    expect(coordsOf(next, 'D')?.coords).toEqual([4, 0]);
    expect(coordsOf(next, 'E')?.coords).toEqual([2, 0]);
  });
});

describe('slid (P3)', () => {
  it('slides a point on a side along it, and leaves a crossing where it is', () => {
    const elements: GraphElement[] = [...corners, AB, circle];
    const on = point('M', [1, 0], { rule: { kind: 'on', of: 'AB', t: 0.25 } });
    expect(slid(on, [3, 2], elements).rule).toEqual({
      kind: 'on',
      of: 'AB',
      t: 0.75,
    });
    const crossing = point('X', [2, 0], {
      rule: { kind: 'cross', of: ['AB', 'c'] },
    });
    expect(slid(crossing, [3, 2], elements)).toEqual(crossing);
  });

  it('keeps an angle-ruled point off its vertex when dropped on it', () => {
    const elements: GraphElement[] = [
      ...corners,
      { id: 'right', points: ['B', 'A', 'C'], type: 'angle' },
      point('V', [3, 3]),
      point('R', [6, 3]),
    ];
    const F = point('F', [3, 5], {
      rule: { at: 'V', far: 2, from: 'R', kind: 'angle', of: 'right' },
    });
    expect(slid(F, [3, 3], [...elements, F]).rule).toMatchObject({
      far: 0.0001,
    });
  });
});

it('settles constructions on moved points and extends the perpendicular foot past an endpoint', () => {
  const of: [string, string] = ['A', 'B'];
  const points = settle([
    point('A', [0, 0]),
    point('B', [4, 0]),
    point('P', [0, 3]),
    ...(['parallel', 'perpendicular', 'foot', 'bisector'] as const).map(
      (kind) => point(kind, [1, 1], { rule: { from: 'P', kind, of } })
    ),
    point('R', [0, 0], { rule: { kind: 'divide', of, ratio: [1, 3] } }),
  ]);
  const placed = at(points);
  expect(placed.get('parallel')).toEqual([4, 3]);
  expect(placed.get('perpendicular')).toEqual([0, 7]);
  expect(placed.get('foot')).toEqual([0, 0]);
  expect(placed.get('bisector')).toEqual([1.5, 0]);
  expect(placed.get('R')).toEqual([1, 0]);
  const moved = at(
    settle(points.map((p) => (p.id === 'P' ? point('P', [5, 3]) : p)))
  );
  expect(moved.get('foot')).toEqual([5, 0]);
  expect(moved.get('parallel')).toEqual([9, 3]);
});

it('shortens a perpendicular on a wide shape without changing its slope', () => {
  const next = settle(
    [
      point('A', [-100, -5]),
      point('B', [100, 5]),
      point('P', [12, 0]),
      point('X', [0, 0], {
        rule: { from: 'P', kind: 'perpendicular', of: ['A', 'B'] },
      }),
    ],
    [400, 20]
  );
  expect(at(next).get('X')).toEqual([11, 20]);
});
