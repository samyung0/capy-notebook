// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readFilm } from './cmv';
import {
  checkLive,
  type LiveMap,
  type LiveObject,
  type LivePath,
  liveBuilder,
  type Slider,
  type Tree,
} from './live';

const A: Slider = {
  digits: 2,
  label: 'a',
  max: 3,
  min: 0,
  name: 'a',
  value: 2,
};
/** X = 2x + 1, Y = 3y − 1. */
const MAP: LiveMap = [2, 0, 1, 0, 3, -1];
const AY: Tree = ['*', 'a', ['sin', 'x']];
const NINE = new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]);

function path(object: LiveObject, values: number[]): LivePath {
  const build = liveBuilder(object, [A]);
  if (build.kind !== 'path') throw new Error('not a path');
  const out = build.path(values);
  if (!out) throw new Error('no value');
  return out;
}

/** Cubic c's control point j, [X, Y, Z]. */
const control = (p: LivePath, c: number, j: number) => [
  ...p.points.subarray(12 * c + 3 * j, 12 * c + 3 * j + 3),
];

describe('live film objects', () => {
  it('agrees with the server on every shared vector', () => {
    const vectors = JSON.parse(
      readFileSync('server/internal/cmvfile/testdata/live-vectors.json', 'utf8')
    ) as { live: unknown; name: string; ok: boolean; sliders: unknown }[];
    // objects 1–9 exist and the film has 3 slides, as in cmvfile_test.go
    const verdicts = vectors.map(({ live, name, sliders }) => [
      name,
      checkLive(sliders, live, NINE, 3) === undefined,
    ]);
    expect(verdicts).toEqual(vectors.map(({ name, ok }) => [name, ok]));
  });

  it("fails a film whose live object isn't one of its objects", () => {
    const bytes = readFileSync('server/internal/cmvfile/testdata/drawn.cmv');
    const n = bytes.readUInt32LE(4);
    const header = JSON.parse(bytes.subarray(8, 8 + n).toString());
    const withLive = (live: unknown) => {
      const head = Buffer.from(
        JSON.stringify({
          ...header,
          live,
          objects: [
            { id: 1, label: 'y', move: false, rotate: false, scale: false },
          ],
          sliders: [A],
        })
      );
      const size = Buffer.alloc(4);
      size.writeUInt32LE(head.length);
      return new Uint8Array(
        Buffer.concat([bytes.subarray(0, 4), size, head, bytes.subarray(8 + n)])
      );
    };
    const graph = { kind: 'graph', map: MAP, samples: 9, x: [0, 1], y: AY };
    expect(
      readFilm(withLive([{ ...graph, object: 1 }])).meta.live
    ).toHaveLength(1);
    expect(() => readFilm(withLive([{ ...graph, object: 2 }]))).toThrow(
      'live objects are broken'
    );
  });

  it('draws a graph through its map, smooth between the samples', () => {
    const p = path(
      {
        kind: 'graph',
        map: MAP,
        object: 1,
        samples: 5,
        x: [0, Math.PI],
        y: AY,
      },
      [2]
    );
    expect([...p.subpaths]).toEqual([0, 4, 0, 0]);
    expect(p.points).toHaveLength(4 * 12);
    for (let i = 0; i < 4; i++) {
      const x = (Math.PI * i) / 4;
      const [X, Y, Z] = control(p, i, 0);
      expect(X).toBeCloseTo(2 * x + 1);
      expect(Y).toBeCloseTo(3 * 2 * Math.sin(x) - 1);
      expect(Z).toBe(0);
    }
    expect(control(p, 3, 3)).toEqual([2 * Math.PI + 1, expect.closeTo(-1), 0]);
    // Catmull-Rom: the first control is a sixth of the way to the next sample
    // past the previous one (the run's first sample is its own previous)
    const [x1, y1] = control(p, 0, 0);
    const [x2, y2] = control(p, 1, 0);
    expect(control(p, 0, 1)).toEqual([
      expect.closeTo(x1 + (x2 - x1) / 6),
      expect.closeTo(y1 + (y2 - y1) / 6),
      0,
    ]);
  });

  it('breaks a graph where it has no value, as at an asymptote', () => {
    // x = 0 is sample 100 of 201: 1/x is infinite there
    const p = path(
      {
        kind: 'graph',
        map: MAP,
        object: 1,
        samples: 201,
        x: [-1, 1],
        y: ['/', 1, 'x'],
      },
      [2]
    );
    // two pieces, neither drawn across x = 0 (samples far off the frame go)
    expect(p.subpaths.length).toBe(8);
    // x = 0 is scene X = 1 through MAP
    expect(p.points[12 * (p.subpaths[1] - 1) + 9]).toBeLessThan(1);
    expect(p.points[12 * p.subpaths[4]]).toBeGreaterThan(1);
  });

  it('breaks a graph that leaps across an asymptote between samples', () => {
    // tan x on [-3, 3]: finite at every sample, crossing pi/2 and -pi/2
    const p = path(
      {
        kind: 'graph',
        map: MAP,
        object: 1,
        samples: 600,
        x: [-3, 3],
        y: ['tan', 'x'],
      },
      [2]
    );
    expect(p.subpaths.length).toBe(12);
  });

  it('draws a parametric curve', () => {
    const p = path(
      {
        kind: 'curve',
        map: [1, 0, 0, 0, 1, 0],
        object: 1,
        samples: 9,
        t: [0, 2 * Math.PI],
        xy: [
          ['*', 'a', ['cos', 't']],
          ['*', 'a', ['sin', 't']],
        ],
      },
      [2]
    );
    expect([...p.subpaths]).toEqual([0, 8, 0, 0]);
    for (let c = 0; c < 8; c++)
      expect(Math.hypot(...control(p, c, 0))).toBeCloseTo(2);
  });

  it('closes an area along the graph and back along y = 0', () => {
    const p = path(
      { kind: 'area', map: MAP, object: 1, samples: 5, x: [0, Math.PI], y: AY },
      [2]
    );
    // 4 cubics on the graph, then down, along the axis and up
    expect([...p.subpaths]).toEqual([0, 7, 1, 0]);
    expect(control(p, 4, 3)).toEqual([2 * Math.PI + 1, -1, 0]);
    expect(control(p, 5, 3)).toEqual([1, -1, 0]);
    expect(control(p, 6, 3)).toEqual(control(p, 0, 0));
  });

  it('draws Riemann rectangles, n from the sliders, heights at the rule', () => {
    const riemann = (rule: 'left' | 'mid', n: Tree): LiveObject => ({
      kind: 'riemann',
      map: [1, 0, 0, 0, 1, 0],
      n,
      object: 1,
      rule,
      x: [0, 1],
      y: ['^', 'x', 2],
    });
    const p = path(riemann('left', ['floor', ['*', 2, 'a']]), [2.6]);
    expect(p.subpaths).toHaveLength(5 * 4);
    for (let i = 0; i < 5; i++) {
      expect([...p.subpaths.subarray(4 * i, 4 * i + 4)]).toEqual([
        4 * i,
        4 * i + 4,
        1,
        0,
      ]);
      // up the right side to f at the left edge
      expect(control(p, 4 * i + 1, 3)).toEqual([
        expect.closeTo((i + 1) / 5),
        expect.closeTo((i / 5) ** 2),
        0,
      ]);
    }
    const mid = path(riemann('mid', 2), [1]);
    expect(control(mid, 1, 3)[1]).toBeCloseTo(0.25 ** 2);
    // clamped to 1000; no value where n isn't finite
    expect(path(riemann('left', ['*', 1000, 'a']), [2]).subpaths).toHaveLength(
      4000
    );
    const build = liveBuilder(riemann('left', ['/', 1, ['-', 'a', 'a']]), [A]);
    expect(build.kind === 'path' && build.path([1])).toBeNull();
  });

  it("gives a point's scene position", () => {
    const build = liveBuilder(
      { at: [1, ['*', 'a', ['sin', 1]]], kind: 'point', map: MAP, object: 1 },
      [A]
    );
    if (build.kind !== 'point') throw new Error('not a point');
    expect(build.at([2])).toEqual([3, expect.closeTo(6 * Math.sin(1) - 1)]);
  });
});
