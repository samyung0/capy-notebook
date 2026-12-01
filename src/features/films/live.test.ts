// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readFilm } from './cmv';
import {
  checkLive,
  type Glyph,
  gradientAt,
  type LiveMap,
  type LiveMap3,
  type LiveMesh,
  type LiveObject,
  type LivePath,
  liveBuilder,
  numberText,
  type Slider,
  styleBuilder,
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

  it('draws an implicit curve where F = 0, a circle as one closed loop', () => {
    const p = path(
      {
        f: ['-', ['+', ['^', 'x', 2], ['^', 'y', 2]], 'a'],
        grid: [80, 80],
        kind: 'implicit',
        map: [1, 0, 0, 0, 1, 0],
        object: 1,
        x: [-2, 2],
        y: [-2, 2],
      },
      [1]
    );
    expect(p.subpaths.length).toBe(4);
    const cubics = p.subpaths[1];
    for (let c = 0; c < cubics; c++)
      expect(Math.hypot(...control(p, c, 0))).toBeCloseTo(1, 2);
    // a loop: it ends where it starts
    expect(control(p, cubics - 1, 3)).toEqual(control(p, 0, 0));
  });

  it('draws a field as one closed arrow outline per grid point', () => {
    // a unit field along x: arrows 1 long by `length`, tip 0.25, shaft 0.05
    const p = path(
      {
        arrows: [2, 3],
        kind: 'field',
        length: ['*', 'a', 'r'],
        map: [1, 0, 0, 0, 1, 0],
        object: 1,
        tip: 0.35,
        uv: [1, 0],
        width: 0.06,
        x: [0, 1],
        y: [0, 2],
      },
      [1]
    );
    expect(p.subpaths).toHaveLength(6 * 4);
    expect([...p.subpaths.subarray(0, 4)]).toEqual([0, 7, 1, 0]);
    // the first arrow, from (0, 0): its tail's corner, its point
    expect(control(p, 0, 0)).toEqual([0, 0.025, 0]);
    expect(control(p, 3, 0)).toEqual([1, 0, 0]);
    // the tip's base, as wide as the tip is long
    expect(control(p, 2, 0)).toEqual([0.75, 0.125, 0]);
    // a vector of no length draws no arrow
    expect(path({ ...fieldOf([0, 0]) }, [1]).subpaths).toHaveLength(0);
  });

  it('follows streamlines by Euler steps inside the box', () => {
    const p = path(
      {
        box: [-1, 1, -1, 1],
        dt: 0.1,
        kind: 'stream',
        lines: [1, 1],
        map: [1, 0, 0, 0, 1, 0],
        object: 1,
        steps: 50,
        uv: ['a', 0],
        x: [0, 1],
        y: [0, 1],
      },
      [1]
    );
    // from (0, 0) right in steps of 0.1 to x = 1 (11 points), then out
    expect([...p.subpaths]).toEqual([0, 10, 0, 0]);
    expect(control(p, 9, 3)[0]).toBeCloseTo(1);
  });

  it('builds a surface mesh on its grid, through the 3D map', () => {
    // X = x, Y = z, Z = -y: a ManimGX-style axes turned up
    const MAP3: LiveMap3 = [1, 0, 0, 0, 0, 0, 1, 0, 0, -1, 0, 0];
    const surface = (z: Tree): LiveObject => ({
      colormap: [-1, 1],
      grid: [2, 3],
      kind: 'surface',
      map: MAP3,
      object: 1,
      x: [0, 2],
      y: [0, 3],
      z,
    });
    const m = mesh(surface(['*', 'a', 'x']), [0.5]);
    expect(m.points).toHaveLength(3 * 12);
    // vertex (i, j) = (1, 2) is x = 1, y = 2, z = 0.5
    expect([...m.points.subarray(3 * 6, 3 * 7)]).toEqual([1, 0.5, -2]);
    expect([...m.triangles.subarray(0, 6)]).toEqual([0, 4, 5, 0, 5, 1]);
    expect(m.triangles).toHaveLength(6 * 6);
    // the plane z = x / 2 tilts its normal back along X
    const n = [...m.normals.subarray(3 * 5, 3 * 6)];
    expect(n[0]).toBeCloseTo(-0.5 / Math.hypot(1, 0.5));
    expect(n[2]).toBeCloseTo(0);
    // the colormap's texel for z = 0.5 of [-1, 1]
    expect(m.uvs[2 * 6]).toBeCloseTo((0.5 + 255 * 0.75) / 256);
    expect(m.uvs[2 * 6 + 1]).toBe(0.5);
    // cells with a corner of no value are left out; the triangles are a new
    // array only when that changes
    const build = liveBuilder(surface(['/', 1, ['-', 'x', 'a']]), [A]);
    if (build.kind !== 'mesh') throw new Error('not a mesh');
    const first = build.mesh([2]).triangles;
    expect(first).toHaveLength(3 * 6);
    expect(build.mesh([2]).triangles).toBe(first);
    expect(build.mesh([0.5]).triangles).toHaveLength(6 * 6);
  });

  it('builds a parametric surface from its three trees in u and v', () => {
    const m = mesh(
      {
        grid: [4, 1],
        kind: 'surface_uv',
        map: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
        object: 1,
        u: [0, 2 * Math.PI],
        v: [0, 1],
        xyz: [['*', 'a', ['cos', 'u']], ['*', 'a', ['sin', 'u']], 'v'],
      },
      [2]
    );
    for (let k = 0; k < 10; k++)
      expect(Math.hypot(m.points[3 * k], m.points[3 * k + 1])).toBeCloseTo(2);
    expect([...m.uvs]).toEqual(new Array(20).fill(0));
  });

  it('reads Riemann rectangles and field arrows as elements, a subpath each', () => {
    const rects = path(
      {
        kind: 'riemann',
        map: MAP,
        n: 'a',
        object: 1,
        rule: 'mid',
        x: [0, 2],
        y: AY,
      },
      [2]
    );
    expect(rects.elements?.names).toEqual(['i', 'n', 'x', 'y']);
    expect([...(rects.elements?.values ?? [])]).toEqual([
      0,
      2,
      0.5,
      2 * Math.sin(0.5),
      1,
      2,
      1.5,
      2 * Math.sin(1.5),
    ]);
    const field = path(
      {
        arrows: [2, 1],
        kind: 'field',
        length: 0.5,
        map: [1, 0, 0, 0, 1, 0],
        object: 1,
        tip: 0.35,
        uv: ['a', 0],
        width: 0.06,
        x: [-1, 1],
        y: [0, 1],
      },
      [3]
    );
    expect(field.subpaths.length / 4).toBe(field.elements?.count);
    expect([...(field.elements?.values ?? [])]).toEqual([
      0, 2, -1, 0, 3, 1, 2, 1, 0, 3,
    ]);
    // an arrow past FAR isn't drawn but keeps its number, as the scene's does
    const far = path(
      {
        arrows: [3, 1],
        kind: 'field',
        length: ['^', 'r', 5],
        map: [1, 0, 0, 0, 1, 0],
        object: 1,
        tip: 0.35,
        uv: ['x', 0],
        width: 0.06,
        x: [1, 3],
        y: [0, 1],
      },
      [1]
    );
    expect(far.elements?.count).toBe(2);
    expect(
      [...(far.elements?.values ?? [])].filter((_, k) => k % 5 < 2)
    ).toEqual([0, 3, 1, 3]);
  });

  it('mixes a gradient as ManimGX does: OKLab for color_gradient, sRGB for fields', () => {
    // color_gradient([BLUE, YELLOW], 5)[1] and [3], from ManimGX
    const BLUE = [
      0.345_098_039_215_686_27, 0.768_627_450_980_392_2,
      0.866_666_666_666_666_7,
    ];
    const YELLOW = [
      0.968_627_450_980_392_2, 0.850_980_392_156_862_7,
      0.435_294_117_647_058_83,
    ];
    const close = (a: number[], b: number[]) =>
      a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
    expect(
      close(
        gradientAt([BLUE, YELLOW], 'oklab', 0.25),
        [0.538_037, 0.797_076, 0.781_304]
      )
    ).toBe(true);
    expect(
      close(
        gradientAt([BLUE, YELLOW], 'oklab', 0.75),
        [0.834_971, 0.838_053, 0.575_773]
      )
    ).toBe(true);
    expect(gradientAt([BLUE, YELLOW], 'oklab', 2)).toEqual(YELLOW);
    expect(
      gradientAt(
        [
          [0, 0, 0],
          [1, 0, 0],
          [1, 1, 1],
        ],
        'srgb',
        0.75
      )
    ).toEqual([1, 0.5, 0.5]);
  });

  it('styles uniformly by liveStyle and per element by liveColors rows', () => {
    const style = styleBuilder(
      {
        fill: {
          mix: 'srgb',
          stops: [
            [0, 0, 0],
            [1, 1, 1],
          ],
          t: ['/', 'i', ['-', 'n', 1]],
        },
        fill_opacity: ['/', 'a', 4],
        stroke: [1, 0, 'a'],
        stroke_width: ['*', 2, 'a'],
      },
      'riemann',
      [A]
    );
    expect(style.perElement).toBe(true);
    const uniform = [...style.uniform([2])];
    expect(uniform.slice(0, 3).every(Number.isNaN)).toBe(true);
    expect(uniform.slice(3)).toEqual(
      [0.5, 1, 0, 1, Number.NaN, 0.04].map((v) => Math.fround(v))
    );
    const values = new Float64Array([0, 3, 0, 0, 1, 3, 0, 0, 2, 3, 0, 0]);
    const rows = style.rows([2], {
      count: 3,
      names: ['i', 'n', 'x', 'y'],
      values,
    });
    expect([...rows.fill.filter((_, k) => k % 4 !== 3)]).toEqual([
      0, 0, 0, 0.5, 0.5, 0.5, 1, 1, 1,
    ]);
    expect(
      [...rows.fill.filter((_, k) => k % 4 === 3)].every(Number.isNaN)
    ).toBe(true);
    expect([...rows.stroke].every(Number.isNaN)).toBe(true);
  });

  it("writes a number as Python's format does: half to even, no negative zero, commas", () => {
    expect(numberText(0.125, 2, false, true)).toBe('0.12');
    expect(numberText(-0.004, 2, false, true)).toBe('0.00');
    expect(numberText(1_234_567.891, 2, false, true)).toBe('1,234,567.89');
    expect(numberText(2.5, 0, false, true)).toBe('2');
    expect(numberText(3.5, 0, false, true)).toBe('4');
    expect(numberText(0.5, 2, true, true)).toBe('+0.50');
    expect(numberText(-1.005, 2, false, true)).toBe('-1.00');
    expect(numberText(1e6, 0, true, false)).toBe('+1000000');
    expect(numberText(Number.NaN, 2, false, false)).toBeNull();
  });

  it("lays a number's glyphs out as DecimalNumber, its edge at the anchor", () => {
    const glyph = (w: number, h: number): Glyph => ({
      box: [w, h],
      points: [
        0,
        0,
        w / 3,
        0,
        (2 * w) / 3,
        0,
        w,
        0,
        w,
        0,
        w,
        h / 2,
        w,
        h / 2,
        w,
        h,
      ],
      subpaths: [0, 2, 0],
    });
    const glyphs = Object.fromEntries(
      [...'0123456789.'].map((c) => [c, glyph(0.2, c === '.' ? 0.05 : 0.3)])
    );
    glyphs['-'] = glyph(0.2, 0.02);
    const object: LiveObject = {
      anchor: [1, 2],
      commas: false,
      digits: 1,
      edge: [-1, 0],
      gap: 0.05,
      glyphs,
      kind: 'number',
      object: 9,
      sign: false,
      value: ['neg', 'a'],
    };
    const p = path(object, [2]);
    // "-2.0": the minus's top at the 2's middle (0.13 to 0.15 over the 2's
    // 0 to 0.3), the box's left middle (0, 0.15) at (1, 2)
    expect(p.subpaths.length / 4).toBe(4);
    const [x0, y0] = control(p, 0, 0);
    expect(x0).toBeCloseTo(1);
    expect(y0).toBeCloseTo(2 - 0.15 + 0.13);
    expect(control(p, 2, 0)[0]).toBeCloseTo(1 + 0.25);
    expect(control(p, 2, 0)[1]).toBeCloseTo(1.85);
  });

  it("gives a number another live object's output: an area's signed size", () => {
    const area: LiveObject = {
      kind: 'area',
      map: MAP,
      object: 6,
      samples: 401,
      x: [0, Math.PI],
      y: AY,
    };
    const dot: Glyph = {
      box: [0.1, 0.1],
      points: [0, 0, 0, 0, 0.1, 0.1, 0.1, 0.1],
      subpaths: [0, 1, 0],
    };
    const number: LiveObject = {
      anchor: [0, 0],
      commas: false,
      digits: 2,
      edge: [-1, -1],
      from: { s: { object: 6, output: 'area' } },
      gap: 0,
      glyphs: Object.fromEntries([...'0123456789.-'].map((c) => [c, dot])),
      kind: 'number',
      object: 9,
      sign: false,
      value: 's',
    };
    const build = liveBuilder(number, [A], [area, number]);
    if (build.kind !== 'path') throw new Error('not a path');
    // a·∫₀^π sin = 2a: "4.00", four glyphs; the same text, the same path
    expect((build.path([2])?.subpaths.length ?? 0) / 4).toBe(4);
    expect(build.path([2])).toBe(build.path([2.000_000_1]));
  });

  it("walks an L-system's turtle: a subpath per run of steps, [ ] branching", () => {
    const tree: LiveObject = {
      angle: 90,
      axiom: 'F',
      depth: ['floor', 'a'],
      heading: 0,
      kind: 'lsystem',
      map: [1, 0, 0, 0, 1, 0],
      max_depth: 2,
      object: 1,
      rules: { F: 'F[+F]F' },
      start: [0, 0],
      step: 1,
    };
    // depth 1, "F[+F]F": along x, up from (1, 0) in the same run; ] goes
    // back to (1, 0) and starts another
    const one = path(tree, [1]);
    expect([...one.subpaths]).toEqual([0, 2, 0, 0, 2, 3, 0, 0]);
    expect(control(one, 1, 3)).toEqual([1, 1, 0]);
    expect(control(one, 2, 0)).toEqual([1, 0, 0]);
    // depth 2 draws 9 steps; a past max_depth stays at 2
    expect(path(tree, [2]).points.length / 12).toBe(9);
    expect(path(tree, [3]).points.length / 12).toBe(9);
  });

  it("plays an IFS's chaos game with mulberry32, as the exporter does", () => {
    const ifs: LiveObject = {
      kind: 'ifs',
      map: [1, 0, 0, 0, 1, 0],
      maps: [
        [0.5, 0, 0, 0.5, 0, 0],
        [0.5, 0, 0, 0.5, 'a', 0],
      ],
      object: 1,
      points: 2,
      seed: 1,
      skip: 0,
      weights: [1, 3],
    };
    const build = liveBuilder(ifs, [A]);
    if (build.kind !== 'cloud') throw new Error('not a cloud');
    // mulberry32(1) gives 0.627 (the second map), then 0.0027 (the first)
    expect([...(build.cloud([0.5]) ?? [])]).toEqual([0.5, 0, 0, 0.25, 0, 0]);
  });
});

function fieldOf(uv: [Tree, Tree]): LiveObject {
  return {
    arrows: [1, 1],
    kind: 'field',
    length: 'r',
    map: [1, 0, 0, 0, 1, 0],
    object: 1,
    tip: 0.35,
    uv,
    width: 0.06,
    x: [0, 1],
    y: [0, 1],
  };
}

function mesh(object: LiveObject, values: number[]): LiveMesh {
  const build = liveBuilder(object, [A]);
  if (build.kind !== 'mesh') throw new Error('not a mesh');
  return build.mesh(values);
}
