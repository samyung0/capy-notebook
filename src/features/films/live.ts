/**
 * Live film objects: a film's `sliders` and the `live` objects drawn from
 * them, read from its header (openwiki/films.md, "Live objects"; the format
 * the exporter, the engine and the server share). `checkLive` refuses a
 * header that breaks the format, as the server's check does
 * (server/internal/cmvfile/live.go; both read testdata/live-vectors.json).
 * `liveBuilder` compiles one live object's trees into closures over a slot
 * array (no `eval`, no `new Function`: Capy's CSPs allow neither) and builds
 * what the engine's `livePath` or `liveMesh` takes, or a point's scene
 * position, for the sliders' values.
 */
import { CALLS } from '@/features/graph/calls';
import { traceRuns } from '@/features/graph/curves';

/** A number, a variable or constant name, or `[op, ...args]`. */
export type Tree = number | string | [string, ...Tree[]];

export interface Slider {
  digits: number;
  label: string;
  max: number;
  min: number;
  name: string;
  /** The slide (index into `slides`) it is shown on; absent: every slide. */
  section?: number;
  /** Its value where the film stops for it: the film's own drawing. */
  value: number;
}

export type Range = [number, number];

/** Math → scene units: X = ax·x + bx·y + cx, Y = ay·x + by·y + cy. */
export type LiveMap = [number, number, number, number, number, number];

/** A surface's math → scene units, rows of [x, y, z, 1]:
 * X = ax·x + bx·y + cx·z + dx, and so for Y and Z. */
export type LiveMap3 = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

/** [nx, ny]: start points (both ends of their range) or cells. */
export type Grid = [number, number];

export type RiemannRule = 'left' | 'mid' | 'right';

export type LiveObject = {
  object: number;
  /** Other parts of the object hidden while the live path shows (a Riemann
   * group's other rectangles: the path draws them all). */
  hide?: number[];
  /** Which of the object's records; absent: 0. */
  part?: number;
} & (
  | { at: [Tree, Tree]; kind: 'point'; map: LiveMap }
  | { kind: 'graph'; map: LiveMap; samples: number; x: Range; y: Tree }
  | { kind: 'curve'; map: LiveMap; samples: number; t: Range; xy: [Tree, Tree] }
  | { kind: 'area'; map: LiveMap; samples: number; x: Range; y: Tree }
  | {
      kind: 'riemann';
      map: LiveMap;
      n: Tree;
      rule: RiemannRule;
      x: Range;
      y: Tree;
    }
  | { f: Tree; grid: Grid; kind: 'implicit'; map: LiveMap; x: Range; y: Range }
  | {
      arrows: Grid;
      kind: 'field';
      length: Tree;
      map: LiveMap;
      tip: number;
      uv: [Tree, Tree];
      width: number;
      x: Range;
      y: Range;
    }
  | {
      box: [number, number, number, number];
      dt: number;
      kind: 'stream';
      lines: Grid;
      map: LiveMap;
      steps: number;
      uv: [Tree, Tree];
      x: Range;
      y: Range;
    }
  | {
      colormap?: Range;
      grid: Grid;
      kind: 'surface';
      map: LiveMap3;
      x: Range;
      y: Range;
      z: Tree;
    }
  | {
      colormap?: Range;
      grid: Grid;
      kind: 'surface_uv';
      map: LiveMap3;
      u: Range;
      v: Range;
      xyz: [Tree, Tree, Tree];
    }
);

/** What the engine's `liveMesh` takes: f32 x, y, z and normal per vertex, its
 * uvs, and the triangles (the same array as last time while the cells drawn
 * are the same, so the page may send none and the engine rewrites the
 * vertices in place). */
export interface LiveMesh {
  normals: Float32Array;
  points: Float32Array;
  triangles: Uint32Array;
  uvs: Float32Array;
}

/** What the engine's `livePath` takes: x, y, z of 4 control points per
 * cubic, and [first, end, closed, 0] per subpath in cubic indices. */
export interface LivePath {
  points: Float64Array;
  subpaths: Uint32Array;
}

export const MAX_SLIDERS = 8;
export const MAX_LIVE = 64;
export const MAX_NODES = 512;
export const MAX_DEPTH = 32;
/** `sliders` and `live` together, as compact JSON. */
export const MAX_LIVE_BYTES = 32 << 10;
export const MAX_SAMPLES = 10_000;
export const MAX_RECTANGLES = 1000;
/** Scene units past which a sample has no value: far off the frame (8 units
 * tall), and kept well inside the GPU's float range. */
const FAR = 100;
/** A graph that jumps more than a frame's height (scene units) between two
 * samples crosses an asymptote: the line breaks there, not drawn across. */
const LEAP = 8;
const MAX_LABEL = 40;
const MAX_DIGITS = 6;
const MAX_PART = 2 ** 32 - 1;
const MAX_HIDE = 1000;
// Rungs 4 and 5, pending Epo's sign-off: an implicit curve's fine cells, a
// field's arrows, streamlines and their steps, a surface's cells.
export const MAX_IMPLICIT_CELLS = 200;
export const MAX_IMPLICIT_GRID = 20_000;
export const MAX_ARROWS = 30;
export const MAX_LINES = 60;
export const MAX_STEPS = 200;
export const MAX_SURFACE_CELLS = 100;
/** A field's tip and shaft width at most, scene units. */
const MAX_ARROW_SIZE = 10;
/** ManimGX's colormap texels (`set_fill_by_value`): a surface's uvs along it. */
const TEXELS = 256;

const ONE_ARG = [
  'sin',
  'cos',
  'tan',
  'asin',
  'acos',
  'atan',
  'sinh',
  'cosh',
  'tanh',
  'exp',
  'ln',
  'log',
  'sqrt',
  'abs',
  'floor',
  'ceil',
  'sign',
] as const;
const TWO_ARGS = ['atan2', 'pow', 'min', 'max'] as const;

/** Capy's graph functions (`log` base 10 with one argument), and the two
 * the graph rows don't call. */
function graphCall(name: string) {
  const fn = CALLS[name];
  if (!fn) throw new Error(`the graph functions have no ${name}`);
  return fn;
}
const FUNCTIONS = new Map<string, (...args: number[]) => number>([
  ...[...ONE_ARG, ...TWO_ARGS]
    .filter((name) => name !== 'sign' && name !== 'atan2')
    .map((name) => [name, graphCall(name)] as const),
  ['sign', Math.sign],
  ['atan2', Math.atan2],
]);

/** Each op's argument count; 0: two or more. */
const ARITY = new Map<string, number>([
  ['+', 0],
  ['*', 0],
  ['-', 2],
  ['/', 2],
  ['^', 2],
  ['neg', 1],
  ...ONE_ARG.map((name) => [name, 1] as [string, number]),
  ...TWO_ARGS.map((name) => [name, 2] as [string, number]),
]);

const CONSTANTS = new Map([
  ['e', Math.E],
  ['pi', Math.PI],
]);
const NAME = /^[a-z][a-z0-9_]{0,15}$/;
const RESERVED = new Set(['x', 'y', 't', 'pi', 'e', ...ARITY.keys()]);
const RULES = new Set(['left', 'right', 'mid']);
/** Kinds' own variables a slider may take elsewhere (x, y and t it never
 * may): a slider named so is refused where its object reads them. */
const UNRESERVED = new Map([
  ['field', ['r']],
  ['surface_uv', ['u', 'v']],
]);

type Fields = Record<string, unknown>;

const isFields = (v: unknown): v is Fields =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isNumber = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);
const isInteger = (v: unknown, low: number, high: number): v is number =>
  Number.isInteger(v) && (v as number) >= low && (v as number) <= high;
const isRange = (v: unknown): v is Range =>
  Array.isArray(v) &&
  v.length === 2 &&
  isNumber(v[0]) &&
  isNumber(v[1]) &&
  v[0] < v[1];
const isGrid = (v: unknown, low: number, high: number): v is Grid =>
  Array.isArray(v) &&
  v.length === 2 &&
  isInteger(v[0], low, high) &&
  isInteger(v[1], low, high);
const isSize = (v: unknown) => isNumber(v) && v > 0 && v <= MAX_ARROW_SIZE;

const encoder = new TextEncoder();
const jsonBytes = (v: unknown) => encoder.encode(JSON.stringify(v)).length;

/** Why `tree` isn't a tree over `names` (and the constants), if it isn't. */
function checkTree(tree: unknown, names: readonly string[]) {
  let nodes = 0;
  const walk = (node: unknown, depth: number): string | undefined => {
    nodes += 1;
    if (nodes > MAX_NODES) return `a tree has more than ${MAX_NODES} nodes`;
    if (depth > MAX_DEPTH) return `a tree is deeper than ${MAX_DEPTH}`;
    if (typeof node === 'number')
      return Number.isFinite(node) ? undefined : 'a number is not finite';
    if (typeof node === 'string')
      return names.includes(node) || CONSTANTS.has(node)
        ? undefined
        : `"${node}" is not a variable there`;
    if (!Array.isArray(node) || typeof node[0] !== 'string')
      return 'a tree node is not a number, a name or [op, ...args]';
    const [op, ...args] = node;
    const arity = ARITY.get(op);
    if (arity === undefined) return `"${op}" is not an op`;
    if (arity === 0 ? args.length < 2 : args.length !== arity)
      return `"${op}" takes ${arity || 'two or more'} arguments`;
    for (const arg of args) {
      const error = walk(arg, depth + 1);
      if (error) return error;
    }
  };
  return walk(tree, 1);
}

function checkSlider(s: unknown, slides: number) {
  if (!isFields(s)) return 'is not an object';
  if (typeof s.name !== 'string' || !NAME.test(s.name) || RESERVED.has(s.name))
    return 'has a name that is not a free variable name';
  if (typeof s.label !== 'string' || [...s.label].length > MAX_LABEL)
    return `has a label that is not text of ${MAX_LABEL} characters at most`;
  if (!isNumber(s.min) || !isNumber(s.max) || s.min >= s.max)
    return 'has no finite min below its max';
  if (!isNumber(s.value) || s.value < s.min || s.value > s.max)
    return 'has a value outside its range';
  if (!isInteger(s.digits, 0, MAX_DIGITS))
    return `has digits outside 0–${MAX_DIGITS}`;
  if ('section' in s && !isInteger(s.section, 0, slides - 1))
    return 'is on a slide the film does not have';
}

function checkObject(o: unknown, sliders: readonly string[]) {
  if (!isFields(o)) return 'is not an object';
  const surface = o.kind === 'surface' || o.kind === 'surface_uv';
  if (
    !Array.isArray(o.map) ||
    o.map.length !== (surface ? 12 : 6) ||
    !o.map.every((v) => isNumber(v))
  )
    return surface
      ? 'has no 3D map of twelve finite numbers'
      : 'has no 2D map of six finite numbers';
  const error = checkKind(o, sliders);
  if (error) return error;
  const own = UNRESERVED.get(o.kind as string);
  const shadowed = sliders.find((s) => own?.includes(s));
  if (shadowed) return `has a slider named ${shadowed}, its own variable`;
}

function checkKind(o: Fields, sliders: readonly string[]) {
  const trees = (field: string, n: number, names: readonly string[]) => {
    const v = o[field];
    if (!Array.isArray(v) || v.length !== n)
      return n === 3
        ? `has no "${field}" of three trees`
        : `has no "${field}" pair of trees`;
    for (const t of v) {
      const error = checkTree(t, names);
      if (error) return `"${field}": ${error}`;
    }
  };
  const tree = (field: string, names: readonly string[]) => {
    const error = checkTree(o[field], names);
    return error && `"${field}": ${error}`;
  };
  const pair = (field: string, names: readonly string[]) =>
    trees(field, 2, names);
  const ranges = (a: string, b: string) =>
    isRange(o[a])
      ? isRange(o[b])
        ? undefined
        : `has no ${b} range`
      : `has no ${a} range`;
  const samples = () =>
    isInteger(o.samples, 2, MAX_SAMPLES)
      ? undefined
      : `has samples outside 2–${MAX_SAMPLES}`;
  const own = (...v: string[]) => [...v, ...sliders];
  switch (o.kind) {
    case 'point':
      return pair('at', sliders);
    case 'graph':
    case 'area':
      if (!isRange(o.x)) return 'has no x range';
      return samples() ?? tree('y', own('x'));
    case 'curve':
      if (!isRange(o.t)) return 'has no t range';
      return samples() ?? pair('xy', own('t'));
    case 'riemann':
      if (!isRange(o.x)) return 'has no x range';
      if (typeof o.rule !== 'string' || !RULES.has(o.rule))
        return 'has a rule that is not left, right or mid';
      return tree('n', sliders) ?? tree('y', own('x'));
    case 'implicit': {
      const error = ranges('x', 'y');
      if (error) return error;
      if (
        !isGrid(o.grid, 2, MAX_IMPLICIT_CELLS) ||
        o.grid[0] * o.grid[1] > MAX_IMPLICIT_GRID
      )
        return `has a grid that is not 2–${MAX_IMPLICIT_CELLS} cells each way, ${MAX_IMPLICIT_GRID} in all`;
      return tree('f', own('x', 'y'));
    }
    case 'field': {
      const error = ranges('x', 'y');
      if (error) return error;
      if (!isGrid(o.arrows, 1, MAX_ARROWS))
        return `has arrows that are not 1–${MAX_ARROWS} each way`;
      if (!isSize(o.tip) || !isSize(o.width))
        return `has a tip or width that is not above 0 and at most ${MAX_ARROW_SIZE}`;
      return pair('uv', own('x', 'y')) ?? tree('length', own('r'));
    }
    case 'stream': {
      const error = ranges('x', 'y');
      if (error) return error;
      if (!isGrid(o.lines, 1, MAX_LINES) || o.lines[0] * o.lines[1] > MAX_LINES)
        return `has lines that are not ${MAX_LINES} in all`;
      if (!isNumber(o.dt) || o.dt <= 0) return 'has a dt that is not above 0';
      if (!isInteger(o.steps, 1, MAX_STEPS))
        return `has steps outside 1–${MAX_STEPS}`;
      const box = o.box;
      if (
        !Array.isArray(box) ||
        box.length !== 4 ||
        !isRange(box.slice(0, 2)) ||
        !isRange(box.slice(2))
      )
        return 'has no box [x0, x1, y0, y1]';
      return pair('uv', own('x', 'y'));
    }
    case 'surface':
    case 'surface_uv': {
      const uv = o.kind === 'surface_uv';
      const [a, b] = uv ? ['u', 'v'] : ['x', 'y'];
      const error = ranges(a, b);
      if (error) return error;
      if (!isGrid(o.grid, 1, MAX_SURFACE_CELLS))
        return `has a grid that is not 1–${MAX_SURFACE_CELLS} cells each way`;
      if ('colormap' in o && !isRange(o.colormap))
        return 'has a colormap that is not a range';
      return uv ? trees('xyz', 3, own(a, b)) : tree('z', own(a, b));
    }
    default:
      return 'has a kind this player does not draw';
  }
}

/** Why a film's `sliders` and `live` break the format, if they do.
 * `objects` are the ids of the film's tagged objects (the header's
 * `objects`), `slides` how many slides it has. */
export function checkLive(
  sliders: unknown,
  live: unknown,
  objects: ReadonlySet<number>,
  slides: number
): string | undefined {
  if (!Array.isArray(sliders) || !Array.isArray(live))
    return 'sliders and live are not lists';
  if (sliders.length > MAX_SLIDERS) return `more than ${MAX_SLIDERS} sliders`;
  if (live.length > MAX_LIVE) return `more than ${MAX_LIVE} live objects`;
  if (jsonBytes(sliders) + jsonBytes(live) > MAX_LIVE_BYTES)
    return `sliders and live take more than ${MAX_LIVE_BYTES} bytes`;
  const names: string[] = [];
  for (const [i, s] of sliders.entries()) {
    const error = checkSlider(s, slides);
    if (error) return `slider ${i} ${error}`;
    const { name } = s as Slider;
    if (names.includes(name)) return `two sliders are named ${name}`;
    names.push(name);
  }
  const parts = new Set<string>();
  for (const [i, o] of live.entries()) {
    const error = checkObject(o, names);
    if (error) return `live object ${i} ${error}`;
    const { hide, object, part = 0 } = o as Fields;
    if (typeof object !== 'number' || !objects.has(object))
      return `live object ${i} names an object the film does not have`;
    if (!isInteger(part, 0, MAX_PART))
      return `live object ${i} has a part that is not a record index`;
    if (
      hide !== undefined &&
      !(
        Array.isArray(hide) &&
        hide.length <= MAX_HIDE &&
        hide.every((h) => isInteger(h, 0, MAX_PART) && h !== part) &&
        new Set(hide).size === hide.length
      )
    )
      return `live object ${i} hides parts that are not up to ${MAX_HIDE} other record indexes`;
    const key = `${object}:${part}`;
    if (parts.has(key)) return `two live objects draw ${key}`;
    parts.add(key);
  }
}

type Evaluate = (slots: Float64Array) => number;

/** A checked tree as a closure over `slots`, each name at its index in
 * `slot`. */
function compile(tree: Tree, slot: ReadonlyMap<string, number>): Evaluate {
  if (typeof tree === 'number') return () => tree;
  if (typeof tree === 'string') {
    const constant = CONSTANTS.get(tree);
    if (constant !== undefined) return () => constant;
    const i = slot.get(tree);
    if (i === undefined) throw new Error(`"${tree}" is not a variable there`);
    return (s) => s[i];
  }
  const [op, ...trees] = tree;
  const args = trees.map((t) => compile(t, slot));
  const [a, b] = args as [Evaluate, Evaluate];
  switch (op) {
    case '+':
      return args.reduce((sum, next) => (s) => sum(s) + next(s));
    case '*':
      return args.reduce((product, next) => (s) => product(s) * next(s));
    case '-':
      return (s) => a(s) - b(s);
    case '/':
      return (s) => a(s) / b(s);
    case '^':
      return (s) => a(s) ** b(s);
    case 'neg':
      return (s) => -a(s);
  }
  const fn = FUNCTIONS.get(op);
  if (!fn) throw new Error(`"${op}" is not an op`);
  return args.length === 1 ? (s) => fn(a(s)) : (s) => fn(a(s), b(s));
}

/** A live object compiled: `at` gives a point's scene position, `path` any
 * 2D kind's cubics, `mesh` a surface's mesh, for the sliders' values (in the
 * film's slider order). Null is no value: a point or a Riemann count that
 * isn't finite, where the page keeps what it drew last. A graph, curve or
 * area with no finite run is an empty path; a surface with no cell drawn has
 * no triangles. */
export type LiveBuild =
  | {
      at: (values: ArrayLike<number>) => [number, number] | null;
      kind: 'point';
    }
  | { kind: 'path'; path: (values: ArrayLike<number>) => LivePath | null }
  | { kind: 'mesh'; mesh: (values: ArrayLike<number>) => LiveMesh };

/** The kind's own variables first (x, then y), then each slider's value. */
function slots(sliders: readonly Slider[], ...own: string[]) {
  const k = own.length;
  const slot = new Map(sliders.map((s, i) => [s.name, i + k]));
  for (const [i, name] of own.entries()) slot.set(name, i);
  const s = new Float64Array(sliders.length + k);
  const set = (values: ArrayLike<number>) => {
    for (let i = 0; i < sliders.length; i++) s[i + k] = values[i];
    return s;
  };
  return { set, slot };
}

/** The k-th of n start points over [lo, hi], both ends included. */
const startAt = (lo: number, hi: number, k: number, n: number) =>
  n > 1 ? lo + ((hi - lo) * k) / (n - 1) : lo;

/** Compiles a checked live object over `sliders`. */
export function liveBuilder(
  object: LiveObject,
  sliders: readonly Slider[]
): LiveBuild {
  if (object.kind === 'surface' || object.kind === 'surface_uv')
    return meshBuilder(object, sliders);
  const [ax, bx, cx, ay, by, cy] = object.map;
  switch (object.kind) {
    case 'point': {
      const { set, slot } = slots(sliders);
      const [fx, fy] = object.at.map((t) => compile(t, slot)) as [
        Evaluate,
        Evaluate,
      ];
      return {
        at: (values) => {
          const s = set(values);
          const x = fx(s);
          const y = fy(s);
          const X = ax * x + bx * y + cx;
          const Y = ay * x + by * y + cy;
          return Number.isFinite(X) && Number.isFinite(Y) ? [X, Y] : null;
        },
        kind: 'point',
      };
    }
    case 'graph':
    case 'area': {
      const { set, slot } = slots(sliders, 'x');
      const f = compile(object.y, slot);
      const [x0, x1] = object.x;
      const n = object.samples;
      const xy = new Float64Array(2 * n);
      const area = object.kind === 'area';
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          for (let i = 0; i < n; i++) {
            const x = x0 + ((x1 - x0) * i) / (n - 1);
            s[0] = x;
            const y = f(s);
            place(xy, i, ax * x + bx * y + cx, ay * x + by * y + cy);
            // an asymptote: the sample further out has no value
            const dy = xy[2 * i + 1] - xy[2 * i - 1];
            if (i > 0 && Math.abs(dy) > LEAP) {
              const out =
                Math.abs(xy[2 * i + 1]) > Math.abs(xy[2 * i - 1]) ? i : i - 1;
              xy[2 * out] = Number.NaN;
            }
          }
          if (!area) return smoothRuns(xy, n);
          // down to y = 0 and back: sample i's x on the axis
          return areaRuns(xy, n, (i) => {
            const x = x0 + ((x1 - x0) * i) / (n - 1);
            return [ax * x + cx, ay * x + cy];
          });
        },
      };
    }
    case 'curve': {
      const { set, slot } = slots(sliders, 't');
      const [fx, fy] = object.xy.map((t) => compile(t, slot)) as [
        Evaluate,
        Evaluate,
      ];
      const [t0, t1] = object.t;
      const n = object.samples;
      const xy = new Float64Array(2 * n);
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          for (let i = 0; i < n; i++) {
            s[0] = t0 + ((t1 - t0) * i) / (n - 1);
            const x = fx(s);
            const y = fy(s);
            place(xy, i, ax * x + bx * y + cx, ay * x + by * y + cy);
          }
          return smoothRuns(xy, n);
        },
      };
    }
    case 'riemann': {
      const { set, slot } = slots(sliders, 'x');
      const count = compile(object.n, slot);
      const f = compile(object.y, slot);
      const [x0, x1] = object.x;
      const offset = { left: 0, mid: 0.5, right: 1 }[object.rule];
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          const counted = Math.floor(count(s));
          if (!Number.isFinite(counted)) return null;
          const n = Math.min(MAX_RECTANGLES, Math.max(1, counted));
          const points = new Float64Array(n * 4 * 12);
          const subpaths = new Uint32Array(n * 4);
          const w = (x1 - x0) / n;
          for (let i = 0; i < n; i++) {
            const left = x0 + i * w;
            const right = left + w;
            s[0] = x0 + (i + offset) * w;
            const value = f(s);
            // kept on the frame's scale: FAR scene units at most
            const reach = FAR / Math.max(1e-9, Math.hypot(bx, by));
            const h = Number.isFinite(value)
              ? Math.max(-reach, Math.min(reach, value))
              : 0;
            // corners on the axis, left and right; (ux, uy) up to f
            const lx = ax * left + cx;
            const ly = ay * left + cy;
            const rx = ax * right + cx;
            const ry = ay * right + cy;
            const ux = bx * h;
            const uy = by * h;
            const c = 4 * i;
            line(points, c, lx, ly, rx, ry);
            line(points, c + 1, rx, ry, rx + ux, ry + uy);
            line(points, c + 2, rx + ux, ry + uy, lx + ux, ly + uy);
            line(points, c + 3, lx + ux, ly + uy, lx, ly);
            subpaths.set([c, c + 4, 1, 0], 4 * i);
          }
          return { points, subpaths };
        },
      };
    }
    case 'implicit': {
      const { set, slot } = slots(sliders, 'x', 'y');
      const f = compile(object.f, slot);
      const [x0, x1] = object.x;
      const [y0, y1] = object.y;
      const [nx, ny] = object.grid;
      const step: [number, number] = [(x1 - x0) / nx, (y1 - y0) / ny];
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          const runs = traceRuns(
            (x, y) => {
              s[0] = x;
              s[1] = y;
              return f(s);
            },
            [x0, y0, x1, y1],
            step
          );
          // the runs one after another, each ended by a point of no value
          let n = 0;
          for (const run of runs) n += run.length + 1;
          const xy = new Float64Array(2 * n);
          let i = 0;
          for (const run of runs) {
            for (const [x, y] of run)
              place(xy, i++, ax * x + bx * y + cx, ay * x + by * y + cy);
            xy.fill(Number.NaN, 2 * i, 2 * ++i);
          }
          return smoothRuns(xy, n);
        },
      };
    }
    case 'field': {
      const { set, slot } = slots(sliders, 'x', 'y');
      const [fu, fv] = object.uv.map((t) => compile(t, slot)) as [
        Evaluate,
        Evaluate,
      ];
      const sized = slots(sliders, 'r');
      const length = compile(object.length, sized.slot);
      const [x0, x1] = object.x;
      const [y0, y1] = object.y;
      const [nx, ny] = object.arrows;
      const { tip, width } = object;
      // 7 corners (x, y) an arrow
      const corners = new Float64Array(14 * nx * ny);
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          const r = sized.set(values);
          let count = 0;
          for (let i = 0; i < nx; i++)
            for (let j = 0; j < ny; j++) {
              const x = startAt(x0, x1, i, nx);
              const y = startAt(y0, y1, j, ny);
              s[0] = x;
              s[1] = y;
              const u = fu(s);
              const v = fv(s);
              const wx = ax * u + bx * v;
              const wy = ay * u + by * v;
              r[0] = Math.hypot(wx, wy);
              const L = length(r);
              const drawn = r[0] > 0 && Number.isFinite(r[0] + L) && L > 0;
              if (!drawn) continue;
              // along the arrow (dx, dy) and across it (-dy, dx)
              const dx = wx / r[0];
              const dy = wy / r[0];
              const T = Math.min(tip, L / 4);
              const W = Math.min(width, L / 20) / 2;
              const px = ax * x + bx * y + cx;
              const py = ay * x + by * y + cy;
              const bx0 = px + dx * (L - T);
              const by0 = py + dy * (L - T);
              const o = 14 * count;
              corners[o] = px - dy * W;
              corners[o + 1] = py + dx * W;
              corners[o + 2] = bx0 - dy * W;
              corners[o + 3] = by0 + dx * W;
              corners[o + 4] = bx0 - (dy * T) / 2;
              corners[o + 5] = by0 + (dx * T) / 2;
              corners[o + 6] = px + dx * L;
              corners[o + 7] = py + dy * L;
              corners[o + 8] = bx0 + (dy * T) / 2;
              corners[o + 9] = by0 - (dx * T) / 2;
              corners[o + 10] = bx0 + dy * W;
              corners[o + 11] = by0 - dx * W;
              corners[o + 12] = px + dy * W;
              corners[o + 13] = py - dx * W;
              let near = true;
              for (let c = o; c < o + 14; c++)
                near &&= Math.abs(corners[c]) <= FAR;
              if (near) count++;
            }
          const points = new Float64Array(7 * 12 * count);
          const subpaths = new Uint32Array(4 * count);
          for (let k = 0; k < count; k++) {
            const o = 14 * k;
            for (let c = 0; c < 7; c++) {
              const d = (c + 1) % 7;
              line(
                points,
                7 * k + c,
                corners[o + 2 * c],
                corners[o + 2 * c + 1],
                corners[o + 2 * d],
                corners[o + 2 * d + 1]
              );
            }
            subpaths.set([7 * k, 7 * k + 7, 1, 0], 4 * k);
          }
          return { points, subpaths };
        },
      };
    }
    case 'stream': {
      const { set, slot } = slots(sliders, 'x', 'y');
      const [fu, fv] = object.uv.map((t) => compile(t, slot)) as [
        Evaluate,
        Evaluate,
      ];
      const [x0, x1] = object.x;
      const [y0, y1] = object.y;
      const [nx, ny] = object.lines;
      const { dt, steps } = object;
      const [left, right, bottom, top] = object.box;
      // each line's points, then one of no value
      const xy = new Float64Array(2 * (steps + 2) * nx * ny);
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          let n = 0;
          for (let i = 0; i < nx; i++)
            for (let j = 0; j < ny; j++) {
              let x = startAt(x0, x1, i, nx);
              let y = startAt(y0, y1, j, ny);
              for (let k = 0; k <= steps; k++) {
                if (!(x >= left && x <= right && y >= bottom && y <= top))
                  break;
                place(xy, n++, ax * x + bx * y + cx, ay * x + by * y + cy);
                s[0] = x;
                s[1] = y;
                const u = fu(s);
                const v = fv(s);
                x += dt * u;
                y += dt * v;
              }
              xy.fill(Number.NaN, 2 * n, 2 * ++n);
            }
          return smoothRuns(xy, n);
        },
      };
    }
  }
}

/** A surface, z = f(x, y) or (x, y, z)(u, v), as a plain mesh on its grid
 * (FORMAT.md): vertex (i, j) at i·(ny + 1) + j, two triangles a cell, a
 * cell with a corner of no value (not finite, or past FAR) left out. The
 * arrays are the builder's own, written again on each call; the triangles
 * are a new array only when the cells drawn change. */
function meshBuilder(
  object: Extract<LiveObject, { kind: 'surface' | 'surface_uv' }>,
  sliders: readonly Slider[]
): LiveBuild {
  const uv = object.kind === 'surface_uv';
  const { set, slot } = slots(sliders, ...(uv ? ['u', 'v'] : ['x', 'y']));
  const fs = (uv ? object.xyz : [object.z]).map((t) => compile(t, slot));
  const [a0, a1] = uv ? object.u : object.x;
  const [b0, b1] = uv ? object.v : object.y;
  const [nx, ny] = object.grid;
  const m = object.map;
  const { colormap } = object;
  const row = ny + 1;
  const n = (nx + 1) * row;
  const scene = new Float64Array(3 * n);
  const ok = new Uint8Array(n);
  const cells = new Uint8Array(nx * ny);
  const mesh: LiveMesh = {
    normals: new Float32Array(3 * n),
    points: new Float32Array(3 * n),
    triangles: new Uint32Array(0),
    uvs: new Float32Array(2 * n),
  };
  let first = true;
  return {
    kind: 'mesh',
    mesh: (values) => {
      const s = set(values);
      const { normals, points, uvs } = mesh;
      for (let i = 0; i <= nx; i++)
        for (let j = 0; j <= ny; j++) {
          const k = i * row + j;
          s[0] = a0 + ((a1 - a0) * i) / nx;
          s[1] = b0 + ((b1 - b0) * j) / ny;
          const x = uv ? fs[0](s) : s[0];
          const y = uv ? fs[1](s) : s[1];
          const z = uv ? fs[2](s) : fs[0](s);
          const X = m[0] * x + m[1] * y + m[2] * z + m[3];
          const Y = m[4] * x + m[5] * y + m[6] * z + m[7];
          const Z = m[8] * x + m[9] * y + m[10] * z + m[11];
          const near =
            Math.abs(X) <= FAR && Math.abs(Y) <= FAR && Math.abs(Z) <= FAR;
          ok[k] = near ? 1 : 0;
          scene[3 * k] = X;
          scene[3 * k + 1] = Y;
          scene[3 * k + 2] = Z;
          points[3 * k] = near ? X : 0;
          points[3 * k + 1] = near ? Y : 0;
          points[3 * k + 2] = near ? Z : 0;
          if (colormap) {
            const [lo, hi] = colormap;
            const t = Math.max(0, Math.min(1, (z - lo) / (hi - lo)));
            uvs[2 * k] = near ? (0.5 + (TEXELS - 1) * t) / TEXELS : 0;
            uvs[2 * k + 1] = 0.5;
          }
        }
      for (let i = 0; i <= nx; i++)
        for (let j = 0; j <= ny; j++) {
          const k = i * row + j;
          if (!ok[k]) continue;
          // differences along i and along j, central where both sides are
          const i0 = i > 0 && ok[k - row] ? k - row : k;
          const i1 = i < nx && ok[k + row] ? k + row : k;
          const j0 = j > 0 && ok[k - 1] ? k - 1 : k;
          const j1 = j < ny && ok[k + 1] ? k + 1 : k;
          const ux = scene[3 * i1] - scene[3 * i0];
          const uy = scene[3 * i1 + 1] - scene[3 * i0 + 1];
          const uz = scene[3 * i1 + 2] - scene[3 * i0 + 2];
          const vx = scene[3 * j1] - scene[3 * j0];
          const vy = scene[3 * j1 + 1] - scene[3 * j0 + 1];
          const vz = scene[3 * j1 + 2] - scene[3 * j0 + 2];
          const nx_ = uy * vz - uz * vy;
          const ny_ = uz * vx - ux * vz;
          const nz_ = ux * vy - uy * vx;
          const len = Math.sqrt(nx_ * nx_ + ny_ * ny_ + nz_ * nz_);
          normals[3 * k] = len > 0 ? nx_ / len : 0;
          normals[3 * k + 1] = len > 0 ? ny_ / len : 0;
          normals[3 * k + 2] = len > 0 ? nz_ / len : 1;
        }
      // the cells drawn (u-major, as ManimGX's lattice), and their triangles
      // when they change
      let changed = first;
      let drawn = 0;
      for (let i = 0; i < nx; i++)
        for (let j = 0; j < ny; j++) {
          const k = i * row + j;
          const keep = ok[k] & ok[k + row] & ok[k + row + 1] & ok[k + 1];
          const c = i * ny + j;
          if (cells[c] !== keep) changed = true;
          cells[c] = keep;
          drawn += keep;
        }
      first = false;
      if (changed) {
        const triangles = new Uint32Array(6 * drawn);
        let t = 0;
        for (let i = 0; i < nx; i++)
          for (let j = 0; j < ny; j++) {
            if (!cells[i * ny + j]) continue;
            const a = i * row + j;
            triangles.set([a, a + row, a + row + 1, a, a + row + 1, a + 1], t);
            t += 6;
          }
        mesh.triangles = triangles;
      }
      return mesh;
    },
  };
}

/** Sample `i` at scene (X, Y), or no value (NaN) past FAR. */
function place(xy: Float64Array, i: number, X: number, Y: number) {
  const near = Math.abs(X) <= FAR && Math.abs(Y) <= FAR;
  xy[2 * i] = near ? X : Number.NaN;
  xy[2 * i + 1] = near ? Y : Number.NaN;
}

const finite = (xy: Float64Array, i: number) =>
  Number.isFinite(xy[2 * i]) && Number.isFinite(xy[2 * i + 1]);

/** Calls `run` with [first, end) of each run of two or more finite points. */
function eachRun(
  xy: Float64Array,
  n: number,
  run: (first: number, end: number) => void
) {
  let first = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && finite(xy, i)) {
      if (first < 0) first = i;
    } else if (first >= 0) {
      if (i - first > 1) run(first, i);
      first = -1;
    }
  }
}

/** A straight cubic from (x0, y0) to (x1, y1), controls at thirds. */
function line(
  points: Float64Array,
  c: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number
) {
  const o = 12 * c;
  points[o] = x0;
  points[o + 1] = y0;
  points[o + 3] = x0 + (x1 - x0) / 3;
  points[o + 4] = y0 + (y1 - y0) / 3;
  points[o + 6] = x0 + (2 * (x1 - x0)) / 3;
  points[o + 7] = y0 + (2 * (y1 - y0)) / 3;
  points[o + 9] = x1;
  points[o + 10] = y1;
}

/** The run [first, end) as cubics from cubic `start` on, bending through its
 * points as `curvePieces` (graph/curves.ts) does: Catmull-Rom, a run that
 * ends on its first point read across the join. Written straight into the
 * engine's array, as this runs on every slider input. */
function smooth(
  xy: Float64Array,
  first: number,
  end: number,
  points: Float64Array,
  start: number
) {
  const last = end - 1;
  const loop =
    end - first > 3 &&
    xy[2 * first] === xy[2 * last] &&
    xy[2 * first + 1] === xy[2 * last + 1];
  for (let i = first; i < last; i++) {
    const p0 = i > first ? i - 1 : loop ? last - 1 : i;
    const p3 = i + 2 <= last ? i + 2 : loop ? first + 1 : i + 1;
    const x1 = xy[2 * i];
    const y1 = xy[2 * i + 1];
    const x2 = xy[2 * i + 2];
    const y2 = xy[2 * i + 3];
    const o = 12 * (start + i - first);
    points[o] = x1;
    points[o + 1] = y1;
    points[o + 3] = x1 + (x2 - xy[2 * p0]) / 6;
    points[o + 4] = y1 + (y2 - xy[2 * p0 + 1]) / 6;
    points[o + 6] = x2 - (xy[2 * p3] - x1) / 6;
    points[o + 7] = y2 - (xy[2 * p3 + 1] - y1) / 6;
    points[o + 9] = x2;
    points[o + 10] = y2;
  }
  return start + last - first;
}

/** Open subpaths through each run of finite scene points. */
function smoothRuns(xy: Float64Array, n: number): LivePath {
  let cubics = 0;
  let runs = 0;
  eachRun(xy, n, (first, end) => {
    cubics += end - first - 1;
    runs += 1;
  });
  const points = new Float64Array(12 * cubics);
  const subpaths = new Uint32Array(4 * runs);
  let c = 0;
  let k = 0;
  eachRun(xy, n, (first, end) => {
    const start = c;
    c = smooth(xy, first, end, points, c);
    subpaths.set([start, c, 0, 0], 4 * k++);
  });
  return { points, subpaths };
}

/** A closed subpath per run of finite scene points: along the curve, down to
 * the axis, back along it and up to the start. `axis` is sample i's point on
 * y = 0. */
function areaRuns(
  xy: Float64Array,
  n: number,
  axis: (i: number) => [number, number]
): LivePath {
  let cubics = 0;
  let runs = 0;
  eachRun(xy, n, (first, end) => {
    cubics += end - first + 2;
    runs += 1;
  });
  const points = new Float64Array(12 * cubics);
  const subpaths = new Uint32Array(4 * runs);
  let c = 0;
  let k = 0;
  eachRun(xy, n, (first, end) => {
    const start = c;
    c = smooth(xy, first, end, points, c);
    const last = end - 1;
    const [b0x, b0y] = axis(first);
    const [b1x, b1y] = axis(last);
    line(points, c++, xy[2 * last], xy[2 * last + 1], b1x, b1y);
    line(points, c++, b1x, b1y, b0x, b0y);
    line(points, c++, b0x, b0y, xy[2 * first], xy[2 * first + 1]);
    subpaths.set([start, c, 1, 0], 4 * k++);
  });
  return { points, subpaths };
}
