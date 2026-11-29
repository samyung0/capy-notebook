/**
 * Live film objects: a film's `sliders` and the `live` objects drawn from
 * them, read from its header (openwiki/films.md, "Live objects"; the format
 * the exporter, the engine and the server share). `checkLive` refuses a
 * header that breaks the format, as the server's check does
 * (server/internal/cmvfile/live.go; both read testdata/live-vectors.json).
 * `liveBuilder` compiles one live object's trees into closures over a slot
 * array (no `eval`, no `new Function`: Capy's CSPs allow neither) and builds
 * what the engine's `livePath` takes, or a point's scene position, for the
 * sliders' values.
 */
import { CALLS } from '@/features/graph/calls';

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

export type RiemannRule = 'left' | 'mid' | 'right';

export type LiveObject = {
  map: LiveMap;
  object: number;
  /** Other parts of the object hidden while the live path shows (a Riemann
   * group's other rectangles: the path draws them all). */
  hide?: number[];
  /** Which of the object's records; absent: 0. */
  part?: number;
} & (
  | { at: [Tree, Tree]; kind: 'point' }
  | { kind: 'graph'; samples: number; x: Range; y: Tree }
  | { kind: 'curve'; samples: number; t: Range; xy: [Tree, Tree] }
  | { kind: 'area'; samples: number; x: Range; y: Tree }
  | { kind: 'riemann'; n: Tree; rule: RiemannRule; x: Range; y: Tree }
);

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
  if (
    !Array.isArray(o.map) ||
    o.map.length !== 6 ||
    !o.map.every((v) => isNumber(v))
  )
    return 'has no 2D map of six finite numbers';
  const tree = (field: string, names: readonly string[]) => {
    const error = checkTree(o[field], names);
    return error && `"${field}": ${error}`;
  };
  const pair = (field: string, names: readonly string[]) => {
    const v = o[field];
    if (!Array.isArray(v) || v.length !== 2)
      return `has no "${field}" pair of trees`;
    const error = checkTree(v[0], names) ?? checkTree(v[1], names);
    return error && `"${field}": ${error}`;
  };
  const samples = () =>
    isInteger(o.samples, 2, MAX_SAMPLES)
      ? undefined
      : `has samples outside 2–${MAX_SAMPLES}`;
  const own = (v: string) => [v, ...sliders];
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
 * other kind's cubics, for the sliders' values (in the film's slider order).
 * Null is no value: a point or a Riemann count that isn't finite, where the
 * page keeps what it drew last. A graph, curve or area with no finite run is
 * an empty path. */
export type LiveBuild =
  | {
      at: (values: ArrayLike<number>) => [number, number] | null;
      kind: 'point';
    }
  | { kind: 'path'; path: (values: ArrayLike<number>) => LivePath | null };

/** Slot 0 is the kind's own variable (x or t), then each slider's value. */
function slots(sliders: readonly Slider[], own?: string) {
  const slot = new Map(sliders.map((s, i) => [s.name, i + 1]));
  if (own) slot.set(own, 0);
  const s = new Float64Array(sliders.length + 1);
  const set = (values: ArrayLike<number>) => {
    for (let i = 0; i < sliders.length; i++) s[i + 1] = values[i];
    return s;
  };
  return { s, set, slot };
}

/** Compiles a checked live object over `sliders`. */
export function liveBuilder(
  object: LiveObject,
  sliders: readonly Slider[]
): LiveBuild {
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
  }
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
