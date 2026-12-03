/**
 * Live film objects: a film's `sliders` and the `live` objects drawn from
 * them, read from its header (openwiki/films.md, "Live objects"; the format
 * the exporter, the engine and the server share). `checkLive` refuses a
 * header that breaks the format, as the server's check does
 * (server/internal/cmvfile/live.go; both read testdata/live-vectors.json).
 * `liveBuilder` compiles one live object's trees into closures over a slot
 * array (no `eval`, no `new Function`: Capy's CSPs allow neither) and builds
 * what the engine's `livePath` or `liveMesh` takes, or a point's scene
 * position, for the sliders' values; `styleBuilder` does so for its style
 * (`liveStyle`, and `liveColors` rows per element).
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

/** RGB in 0–1 as three trees, or a gradient: `t` in 0–1 along evenly spaced
 * stops, mixed in OKLab (ManimGX's `color_gradient`) or sRGB (its fields'
 * colours by length). */
export type LiveColor =
  | [Tree, Tree, Tree]
  | { mix: 'oklab' | 'srgb'; stops: [number, number, number][]; t: Tree };

/** A part's style from the sliders (and, per element, the kind's element
 * variables): colours and opacities in 0–1, the stroke's width in ManimGX's
 * units (hundredths of a scene unit). Absent: the record's own. */
export interface LiveStyle {
  fill?: LiveColor;
  fill_opacity?: Tree;
  stroke?: LiveColor;
  stroke_opacity?: Tree;
  stroke_width?: Tree;
}

/** What a number may show of another live object: an area's signed size, a
 * Riemann sum's, a point's x or y (math units). */
export type LiveOutput = 'area' | 'sum' | 'x' | 'y';

export interface LiveRef {
  object: number;
  output: LiveOutput;
  part?: number;
}

/** A character's outline at the film's size: its box (ManimGX's
 * `boundary_box`) [width, height], x, y of 4 control points per cubic from
 * the box's lower left, and [first, end, closed] per subpath. */
export interface Glyph {
  box: [number, number];
  points: number[];
  subpaths: number[];
}

export type LiveObject = {
  object: number;
  /** Other parts of the object hidden while the live path shows (a Riemann
   * group's other rectangles: the path draws them all). */
  hide?: number[];
  /** Which of the object's records; absent: 0. */
  part?: number;
  style?: LiveStyle;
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
  | { kind: 'style' }
  | {
      angle: Tree;
      /** Letters and the turtle's + - [ ] |: F and G draw a step. */
      axiom: string;
      /** In the sliders: floored, kept to 0–`max_depth`. */
      depth: Tree;
      heading: Tree;
      kind: 'lsystem';
      map: LiveMap;
      max_depth: number;
      rules: Record<string, string>;
      start: [Tree, Tree];
      step: Tree;
    }
  | {
      kind: 'ifs';
      map: LiveMap;
      /** Each [a, b, c, d, e, f]: (x, y) → (ax + by + e, cx + dy + f). */
      maps: Tree[][];
      points: number;
      seed: number;
      skip: number;
      weights: Tree[];
    }
  | FractalFields
  | {
      /** The scene point the number's box keeps at `edge` (ManimGX's
       * `edge_to_fix`: each of x, y −1 low, 0 middle, 1 high). */
      anchor: [number, number];
      commas: boolean;
      digits: number;
      edge: [number, number];
      /** Other live objects' outputs the value reads, by name. */
      from?: Record<string, LiveRef>;
      /** Scene units between characters' boxes. */
      gap: number;
      glyphs: Record<string, Glyph>;
      kind: 'number';
      sign: boolean;
      value: Tree;
    }
);

/** A picture computed per pixel from a preset kernel (addendum 4), drawn
 * by the page over `box` (fractal.ts). */
type FractalFields = {
  /** [x0, x1, y0, y1], scene units. */
  box: [number, number, number, number];
  colors: [number, number, number][];
  inside: [number, number, number];
  kind: 'fractal';
  /** The plane at the box's left, right, bottom and top edges. */
  window: [Tree, Tree, Tree, Tree];
} & (
  | {
      c: [Tree, Tree];
      cycle: number;
      iterations: number;
      kernel: 'julia';
      power: number;
    }
  | { cycle: number; iterations: number; kernel: 'mandelbrot'; power: number }
  | {
      /** [re, im] each, from the highest power down. */
      coefficients: [Tree, Tree][];
      iterations: number;
      kernel: 'newton';
    }
  | { f: Tree; kernel: 'field'; range: Range }
  | {
      /** The film's own formula (addendum 5): complex trees in p (the
       * pixel's point), i, pi, e and the sliders; `step` also in z, c and
       * w (the previous z, first 0). */
      c: Tree;
      cycle: number;
      /** Smooth escape colouring's degree: a whole number or a slider
       * (rounded); without one, plain step counts. */
      degree?: number | string;
      iterations: number;
      kernel: 'iterate';
      step: Tree;
      stop: Stop;
      z0: Tree;
    }
);

/** Where an iterate fractal stops: past radius `escape`, or once a step's
 * |Δz|² is below `converge` (coloured by its count or z's angle). */
export type Stop =
  | { escape: number }
  | { color: 'angle' | 'count'; converge: number };

export type Fractal = Extract<LiveObject, { kind: 'fractal' }>;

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

/** A path's elements (a Riemann sum's rectangles, a field's arrows drawn),
 * a subpath each: `values[k * names.length + j]` is element k's variable
 * `names[j]`. */
export interface LiveElements {
  count: number;
  names: readonly string[];
  values: Float64Array;
}

/** What the engine's `livePath` takes: x, y, z of 4 control points per
 * cubic, and [first, end, closed, 0] per subpath in cubic indices. */
export interface LivePath {
  elements?: LiveElements;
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
/** Addendum 2's caps (pending Epo's sign-off): a gradient's stops, a
 * number's `from` names, a glyph's cubics and subpaths, every glyph's JSON
 * together (outside `MAX_LIVE_BYTES`), the characters a number draws. */
export const MAX_STOPS = 16;
export const MAX_FROM = 4;
export const MAX_GLYPH_CUBICS = 256;
export const MAX_GLYPH_SUBPATHS = 64;
export const MAX_GLYPH_BYTES = 64 << 10;
/** One slider move's worst case over every live object, in tree nodes
 * evaluated (`liveWork`; Epo 2026-12-01): about 15 ms of the page's
 * time on an M1. */
export const MAX_WORK = 4_000_000;
/** An implicit curve's evaluations per fine cell counted (Epo 2026-12-01,
 * ×5): its worst is 10 (its corner, four halvings on each of two crossed
 * edges and a saddle's middle), but the coarse pass leaves most cells
 * untouched; the busiest curve measured took 4.7 (a circle 0.36). */
const IMPLICIT_EVALUATIONS = 5;
/** One chaos-game iteration's share of `MAX_WORK`, in tree nodes (pending
 * Epo's sign-off). */
const IFS_ITERATION = 4;
const MAX_TEXT = 24;
/** A glyph's box and points, and a number's gap, in scene units. */
const MAX_GLYPH_SIZE = 10;
const GLYPHS = '0123456789.-,+';
/** A field's tip and shaft width at most, scene units. */
const MAX_ARROW_SIZE = 10;
// Addendum 3 (pending Epo's sign-off): an L-system's rules, the letters of
// its axiom and each rule, its deepest depth, the string and drawn steps it
// may grow to by then; an IFS's maps, points and the iterations it skips.
export const MAX_RULES = 16;
export const MAX_SYMBOLS = 64;
export const MAX_DEPTH_DRAWN = 12;
export const MAX_LSYSTEM_LENGTH = 200_000;
export const MAX_LSYSTEM_STEPS = 20_000;
export const MAX_MAPS = 8;
export const MAX_IFS_POINTS = 100_000;
export const MAX_IFS_SKIP = 1000;
// Addendum 4 (pending Epo's sign-off): an iterating kernel's iterations,
// the colours a fractal mixes, a Newton polynomial's coefficients (degree
// 2–8) and an escape kernel's power.
export const MAX_ITERATIONS = 2000;
export const MAX_COLORS = 16;
export const MAX_COEFFICIENTS = 9;
export const MAX_POWER = 8;
const KERNELS = new Set(['mandelbrot', 'julia', 'newton', 'field', 'iterate']);
// Addendum 5 (Epo 2026-12-03, D1 and D3): an iterate fractal's complex trees'
// nodes and a power's exponent; its escape radius and convergence ε, its
// smooth colouring's degree (pending Epo's sign-off, like addendum 4's).
export const MAX_COMPLEX_NODES = 64;
export const MAX_EXPONENT = 16;
export const MAX_ESCAPE = 1e4;
export const MIN_CONVERGE = 1e-10;
export const MAX_CONVERGE = 1e-2;
/** An iterate fractal's settle draw at most, in `stepCost` units per pixel:
 * iterations × (its step's cost + `LOOP_COST`); about 480 ms at 1920×1080 on
 * an M1, 2.2 times the built-in kernels' worst (pending Epo's sign-off;
 * bench/manim/reports/2026-12-03-iterate-gpu-cost.md). */
export const MAX_GPU_WORK = 160_000;
/** One iteration's own cost (the escape or convergence test, the loop). */
const LOOP_COST = 25;
/** Counts past every cap stop growing here (exact in a double). */
const SATURATED = 1e15;
const LETTERS = /^[A-Za-z+\-[\]|]*$/;
const RULE_KEY = /^[A-Za-z]$/;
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
type Arity = ReadonlyMap<string, number>;
const ARITY: Arity = new Map<string, number>([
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
/** An iterate fractal's complex ops (addendum 5): no ln, sqrt, arg or real
 * powers (their branch cuts land differently in f32 and f64); `^` takes a
 * whole exponent 0–16, a number or a slider. */
const COMPLEX_ARITY: Arity = new Map<string, number>([
  ['+', 0],
  ['*', 0],
  ['-', 2],
  ['/', 2],
  ['^', 2],
  ...[
    'neg',
    're',
    'im',
    'conj',
    'abs',
    'exp',
    'sin',
    'cos',
    'sinh',
    'cosh',
  ].map((name) => [name, 1] as [string, number]),
]);
/** An iterate fractal's own names: a slider named so, or after a complex
 * op, is refused there. */
const COMPLEX_NAMES = ['z', 'c', 'p', 'w', 'i'];
const ITERATE_OWN = [...COMPLEX_NAMES, ...COMPLEX_ARITY.keys()];
const NAME = /^[a-z][a-z0-9_]{0,15}$/;
const RESERVED = new Set(['x', 'y', 't', 'pi', 'e', ...ARITY.keys()]);
const RULES = new Set(['left', 'right', 'mid']);
/** Kinds' own variables a slider may take elsewhere (x, y and t it never
 * may): a slider named so is refused where its object reads them. */
const UNRESERVED = new Map([
  ['field', ['r']],
  ['lsystem', ['d']],
  ['surface_uv', ['u', 'v']],
]);
/** A styled kind's element variables (a style tree reading one is per
 * element); `i` and `n` a slider may not take where its object has a style. */
const RIEMANN = ['i', 'n', 'x', 'y'] as const;
const FIELD = ['i', 'n', 'x', 'y', 'r'] as const;
const ELEMENTS = new Map<string, readonly string[]>([
  ['riemann', RIEMANN],
  ['field', FIELD],
]);
const MIXES = new Set(['oklab', 'srgb']);
const OUTPUTS = new Map<string, readonly LiveOutput[]>([
  ['area', ['area']],
  ['riemann', ['sum']],
  ['point', ['x', 'y']],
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

/** Why `tree` isn't a tree over `names` (and the constants) and `ops`, if
 * it isn't. */
function checkTree(
  tree: unknown,
  names: readonly string[],
  ops = ARITY,
  most = MAX_NODES
) {
  let nodes = 0;
  const walk = (node: unknown, depth: number): string | undefined => {
    nodes += 1;
    if (nodes > most) return `a tree has more than ${most} nodes`;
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
    const arity = ops.get(op);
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

/** Each slider's [min, max] by name. */
type Ranges = ReadonlyMap<string, Range>;

function checkObject(o: unknown, sliders: readonly string[], ranges: Ranges) {
  if (!isFields(o)) return 'is not an object';
  const surface = o.kind === 'surface' || o.kind === 'surface_uv';
  const mapped =
    o.kind !== 'style' && o.kind !== 'number' && o.kind !== 'fractal';
  if (
    mapped &&
    (!Array.isArray(o.map) ||
      o.map.length !== (surface ? 12 : 6) ||
      !o.map.every((v) => isNumber(v)))
  )
    return surface
      ? 'has no 3D map of twelve finite numbers'
      : 'has no 2D map of six finite numbers';
  const error = checkKind(o, sliders, ranges);
  if (error) return error;
  const styled = 'style' in o;
  if (styled || o.kind === 'style') {
    const error = checkStyle(o.style, o, sliders);
    if (error) return `"style": ${error}`;
  }
  const own = [
    ...(UNRESERVED.get(o.kind as string) ?? []),
    ...(o.kind === 'fractal' && o.kernel === 'iterate' ? ITERATE_OWN : []),
    ...(styled && ELEMENTS.has(o.kind as string) ? ['i', 'n'] : []),
  ];
  const shadowed = sliders.find((s) => own.includes(s));
  if (shadowed) return `has a slider named ${shadowed}, its own variable`;
}

/** Why `style` isn't a style for object `o` (its kind's element variables
 * and the sliders), if it isn't. */
function checkStyle(style: unknown, o: Fields, sliders: readonly string[]) {
  if (!isFields(style)) return 'is not an object';
  const elements = ELEMENTS.get(o.kind as string) ?? [];
  const names = [...elements, ...sliders];
  const tree = (key: string, names: readonly string[]) => {
    const error = checkTree(style[key], names);
    return error && `"${key}": ${error}`;
  };
  const color = (key: string) => {
    const c = style[key];
    if (Array.isArray(c)) {
      if (c.length !== 3) return `"${key}" is not three trees or a gradient`;
      for (const t of c) {
        const error = checkTree(t, names);
        if (error) return `"${key}": ${error}`;
      }
      return;
    }
    if (!isFields(c)) return `"${key}" is not three trees or a gradient`;
    if (typeof c.mix !== 'string' || !MIXES.has(c.mix))
      return `"${key}" mixes neither in oklab nor in srgb`;
    const { stops } = c;
    if (
      !Array.isArray(stops) ||
      stops.length < 2 ||
      stops.length > MAX_STOPS ||
      !stops.every(
        (rgb) =>
          Array.isArray(rgb) &&
          rgb.length === 3 &&
          rgb.every((v) => isNumber(v) && v >= 0 && v <= 1)
      )
    )
      return `"${key}" has not 2–${MAX_STOPS} stops of three numbers in 0–1`;
    const error = checkTree(c.t, names);
    return error && `"${key}": ${error}`;
  };
  if (
    (o.kind === 'surface' || o.kind === 'surface_uv') &&
    'colormap' in o &&
    ('fill' in style || 'stroke' in style)
  )
    return 'a surface coloured by its colormap keeps its colours';
  for (const key of ['fill', 'stroke'])
    if (key in style) {
      const error = color(key);
      if (error) return error;
    }
  for (const key of ['fill_opacity', 'stroke_opacity'])
    if (key in style) {
      const error = tree(key, names);
      if (error) return error;
    }
  if ('stroke_width' in style) return tree('stroke_width', sliders);
}

/** Why a number's `glyphs` aren't the characters it may draw, if they
 * aren't. */
function checkGlyphs(o: Fields) {
  const { glyphs } = o;
  if (!isFields(glyphs)) return 'has no glyphs';
  const needed = [
    ...'0123456789-',
    ...((o.digits as number) > 0 ? '.' : ''),
    ...(o.commas ? ',' : ''),
    ...(o.sign ? '+' : ''),
  ];
  const missing = needed.find((c) => !(c in glyphs));
  if (missing) return `has no glyph for "${missing}"`;
  for (const [c, g] of Object.entries(glyphs)) {
    if (c.length !== 1 || !GLYPHS.includes(c))
      return `has a glyph for "${c}", not one of ${GLYPHS}`;
    const size = (v: unknown) => isNumber(v) && Math.abs(v) <= MAX_GLYPH_SIZE;
    if (
      !isFields(g) ||
      !Array.isArray(g.box) ||
      g.box.length !== 2 ||
      !g.box.every((v) => size(v) && (v as number) >= 0)
    )
      return `has a glyph "${c}" without a box of two sizes`;
    const { points, subpaths } = g;
    const cubics = Array.isArray(points) ? points.length / 8 : 0;
    if (
      !Array.isArray(points) ||
      !Number.isInteger(cubics) ||
      cubics < 1 ||
      cubics > MAX_GLYPH_CUBICS ||
      !points.every(size)
    )
      return `has a glyph "${c}" whose points are not 1–${MAX_GLYPH_CUBICS} cubics within ${MAX_GLYPH_SIZE} units`;
    const runs = Array.isArray(subpaths) ? subpaths.length / 3 : 0;
    if (
      !Array.isArray(subpaths) ||
      !Number.isInteger(runs) ||
      runs < 1 ||
      runs > MAX_GLYPH_SUBPATHS
    )
      return `has a glyph "${c}" without 1–${MAX_GLYPH_SUBPATHS} subpaths`;
    for (let k = 0; k < subpaths.length; k += 3) {
      const [first, end, closed] = subpaths.slice(k, k + 3);
      if (
        !isInteger(first, 0, cubics - 1) ||
        !isInteger(end, first + 1, cubics) ||
        !isInteger(closed, 0, 1)
      )
        return `has a glyph "${c}" with a subpath that is not [first, end, closed] of its cubics`;
    }
  }
}

function checkKind(o: Fields, sliders: readonly string[], bounds: Ranges) {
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
    case 'style':
      return 'style' in o ? undefined : 'has no style';
    case 'lsystem':
    case 'ifs':
      return checkDesign(o, sliders);
    case 'fractal':
      return checkFractal(o, sliders, bounds);
    case 'number': {
      const { from } = o;
      const names = [...sliders];
      if (from !== undefined) {
        if (!isFields(from) || Object.keys(from).length > MAX_FROM)
          return `has a from that is not up to ${MAX_FROM} named outputs`;
        for (const [name, ref] of Object.entries(from)) {
          if (!NAME.test(name) || RESERVED.has(name) || sliders.includes(name))
            return `has a from name ${name} that is not a free variable name`;
          if (
            !isFields(ref) ||
            typeof ref.object !== 'number' ||
            ('part' in ref && !isInteger(ref.part, 0, MAX_PART)) ||
            typeof ref.output !== 'string' ||
            !['area', 'sum', 'x', 'y'].includes(ref.output)
          )
            return `has a from ${name} that is not an object, part and output`;
          names.push(name);
        }
      }
      if (!isInteger(o.digits, 0, MAX_DIGITS))
        return `has digits outside 0–${MAX_DIGITS}`;
      if (typeof o.sign !== 'boolean' || typeof o.commas !== 'boolean')
        return 'has no sign and commas';
      if (!isNumber(o.gap) || o.gap < 0 || o.gap > MAX_GLYPH_SIZE)
        return `has a gap that is not 0–${MAX_GLYPH_SIZE} units`;
      const { anchor, edge } = o;
      if (
        !Array.isArray(anchor) ||
        anchor.length !== 2 ||
        !anchor.every((v) => isNumber(v) && Math.abs(v) <= FAR)
      )
        return `has no anchor of two numbers within ${FAR} units`;
      if (
        !Array.isArray(edge) ||
        edge.length !== 2 ||
        !edge.every((v) => v === -1 || v === 0 || v === 1)
      )
        return 'has an edge that is not two of -1, 0 and 1';
      return checkGlyphs(o) ?? tree('value', names);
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

/** Whether `v` is `low`–MAX_SYMBOLS letters whose brackets close in order. */
function isWord(v: unknown, low: number): v is string {
  if (typeof v !== 'string' || v.length < low || v.length > MAX_SYMBOLS)
    return false;
  if (!LETTERS.test(v)) return false;
  let depth = 0;
  for (const c of v) {
    depth += c === '[' ? 1 : c === ']' ? -1 : 0;
    if (depth < 0) return false;
  }
  return depth === 0;
}

/** The longest string an L-system grows to at any depth up to `depth`, and
 * the most steps it draws (F, G), counted with each letter's rule (never
 * expanded), saturating at SATURATED. */
export function lsystemGrowth(
  axiom: string,
  rules: Readonly<Record<string, string>>,
  depth: number
): [number, number] {
  const letters = [
    ...new Set([
      ...axiom,
      ...Object.keys(rules),
      ...Object.values(rules).join(''),
    ]),
  ].sort();
  const at = new Map(letters.map((c, i) => [c, i]));
  const index = (c: string) => at.get(c) ?? 0;
  const bodies = letters.map((c) => [...(rules[c] ?? c)].map(index));
  const draws = ['F', 'G'].flatMap((c) => (at.has(c) ? [index(c)] : []));
  let count = new Float64Array(letters.length);
  for (const c of axiom) count[index(c)]++;
  const drawn = () =>
    Math.min(
      draws.reduce((n, i) => n + count[i], 0),
      SATURATED
    );
  let longest = axiom.length;
  let most = drawn();
  for (let k = 0; k < depth; k++) {
    const grown = new Float64Array(letters.length);
    for (const [i, n] of count.entries()) {
      if (!n) continue;
      for (const j of bodies[i]) grown[j] = Math.min(grown[j] + n, SATURATED);
    }
    count = grown;
    longest = Math.max(
      longest,
      Math.min(
        count.reduce((a, b) => a + b, 0),
        SATURATED
      )
    );
    most = Math.max(most, drawn());
  }
  return [longest, most];
}

/** Why an L-system or IFS breaks addendum 3, if it does. */
function checkDesign(o: Fields, sliders: readonly string[]) {
  const trees = (
    v: unknown,
    n: number,
    what: string,
    names: readonly string[]
  ) => {
    if (!Array.isArray(v) || v.length !== n)
      return `has ${what} that is not ${n} trees`;
    for (const t of v) {
      const error = checkTree(t, names);
      if (error) return `${what}: ${error}`;
    }
  };
  if (o.kind === 'ifs') {
    const { maps } = o;
    if (!Array.isArray(maps) || maps.length < 1 || maps.length > MAX_MAPS)
      return `has maps that are not 1–${MAX_MAPS}`;
    for (const m of maps) {
      const error = trees(m, 6, 'a map', sliders);
      if (error) return error;
    }
    const error = trees(o.weights, maps.length, 'weights', sliders);
    if (error) return error;
    if (!isInteger(o.points, 1, MAX_IFS_POINTS))
      return `has points outside 1–${MAX_IFS_POINTS}`;
    if (!isInteger(o.skip, 0, MAX_IFS_SKIP))
      return `has a skip outside 0–${MAX_IFS_SKIP}`;
    if (!isInteger(o.seed, 0, MAX_PART))
      return 'has a seed that is not a whole number below 2^32';
    return;
  }
  const { axiom, rules } = o;
  if (!isWord(axiom, 1))
    return `has an axiom that is not 1–${MAX_SYMBOLS} letters with its brackets closed`;
  if (!isFields(rules) || Object.keys(rules).length > MAX_RULES)
    return `has rules that are not up to ${MAX_RULES} letters' rules`;
  for (const [key, body] of Object.entries(rules)) {
    if (!RULE_KEY.test(key)) return `has a rule for "${key}", not one letter`;
    if (!isWord(body, 0))
      return `has a rule for ${key} that is not up to ${MAX_SYMBOLS} letters with its brackets closed`;
  }
  if (!isInteger(o.max_depth, 0, MAX_DEPTH_DRAWN))
    return `has a max_depth outside 0–${MAX_DEPTH_DRAWN}`;
  const [longest, steps] = lsystemGrowth(
    axiom,
    rules as Record<string, string>,
    o.max_depth
  );
  if (longest > MAX_LSYSTEM_LENGTH || steps > MAX_LSYSTEM_STEPS)
    return `grows past ${MAX_LSYSTEM_LENGTH} letters or ${MAX_LSYSTEM_STEPS} steps by its max_depth`;
  const own = ['d', ...sliders];
  const depth = checkTree(o.depth, sliders);
  if (depth) return `"depth": ${depth}`;
  for (const field of ['angle', 'step', 'heading']) {
    const error = checkTree(o[field], own);
    if (error) return `"${field}": ${error}`;
  }
  return trees(o.start, 2, 'a start', own);
}

const isColor = (v: unknown) =>
  Array.isArray(v) &&
  v.length === 3 &&
  v.every((x) => isNumber(x) && x >= 0 && x <= 1);

/** Why a fractal breaks addendum 4 (or 5, an iterate's), if it does. */
function checkFractal(o: Fields, sliders: readonly string[], ranges: Ranges) {
  const trees = (v: unknown, n: number, what: string) => {
    if (!Array.isArray(v) || v.length !== n)
      return `has ${what} that is not ${n} trees`;
    for (const t of v) {
      const error = checkTree(t, sliders);
      if (error) return `${what}: ${error}`;
    }
  };
  const { box, colors, kernel } = o;
  if (typeof kernel !== 'string' || !KERNELS.has(kernel))
    return 'has a kernel that is not mandelbrot, julia, newton, field or iterate';
  if ('style' in o) return "has a style (a fractal's colours are its own)";
  if (
    !Array.isArray(box) ||
    box.length !== 4 ||
    !isRange(box.slice(0, 2)) ||
    !isRange(box.slice(2))
  )
    return 'has no box [x0, x1, y0, y1]';
  if (box.some((x: number) => Math.abs(x) > FAR))
    return `has a box past ${FAR} scene units`;
  const window = trees(o.window, 4, 'a window');
  if (window) return window;
  if (!Array.isArray(colors) || colors.length < 2 || colors.length > MAX_COLORS)
    return `has colors that are not 2–${MAX_COLORS}`;
  if (!colors.every(isColor))
    return 'has a colour that is not [r, g, b] in 0–1';
  if (!isColor(o.inside)) return 'has an inside that is not [r, g, b] in 0–1';
  if (kernel === 'field') {
    if (!isRange(o.range)) return 'has no range [lo, hi]';
    const error = checkTree(o.f, ['x', 'y', ...sliders]);
    return error && `"f": ${error}`;
  }
  if (!isInteger(o.iterations, 1, MAX_ITERATIONS))
    return `has iterations outside 1–${MAX_ITERATIONS}`;
  if (kernel === 'iterate') return checkIterate(o, sliders, ranges);
  if (kernel === 'newton') {
    const cs = o.coefficients;
    if (!Array.isArray(cs) || cs.length < 3 || cs.length > MAX_COEFFICIENTS)
      return `has coefficients that are not 3–${MAX_COEFFICIENTS}`;
    for (const c of cs) {
      const error = trees(c, 2, 'a coefficient');
      if (error) return error;
    }
    return;
  }
  if (!isInteger(o.power, 2, MAX_POWER))
    return `has a power outside 2–${MAX_POWER}`;
  if (!isNumber(o.cycle) || o.cycle <= 0 || o.cycle > MAX_ITERATIONS)
    return `has a cycle that is not above 0 and at most ${MAX_ITERATIONS}`;
  if (kernel === 'julia') return trees(o.c, 2, 'a c');
}

/** A whole number in [low, high], or a slider whose range lies in it (read
 * rounded). */
const isWhole = (v: unknown, low: number, high: number, ranges: Ranges) => {
  if (typeof v !== 'string') return isInteger(v, low, high);
  const range = ranges.get(v);
  return range !== undefined && range[0] >= low && range[1] <= high;
};

/** x rounded half to even, as WGSL's `round` and Python's `round`. */
const roundEven = (x: number) => {
  const r = Math.round(x);
  return r - x === 0.5 && r % 2 !== 0 ? r - 1 : r;
};

/** The whole numbers a whole-number-or-slider `v` may be (a slider's range
 * rounded). */
const wholes = (v: number | string, ranges: Ranges) => {
  if (typeof v === 'number') return [v];
  const [lo, hi] = ranges.get(v) as Range;
  const out: number[] = [];
  for (let e = roundEven(lo); e <= roundEven(hi); e++) out.push(e);
  return out;
};

/** Square and multiply's multiplications for x^e. */
const powerSteps = (e: number) =>
  e === 0
    ? 0
    : e.toString(2).length + e.toString(2).replaceAll('0', '').length - 1;

/** A checked complex tree's GPU cost per evaluation (`MAX_GPU_WORK`'s
 * units, about one complex add each, measured on an M1): ×, ÷ and the
 * functions by what they run, `^` square-and-multiply at its costliest
 * exponent (15 costs more than 16). */
export function stepCost(tree: Tree, ranges: Ranges): number {
  if (!Array.isArray(tree)) return 0;
  const [op, ...args] = tree;
  if (op === '^') {
    const steps = Math.max(
      ...wholes(args[1] as number | string, ranges).map(powerSteps)
    );
    return stepCost(args[0] as Tree, ranges) + COST['*'] * steps;
  }
  const inner = args.reduce((sum: number, t) => sum + stepCost(t, ranges), 0);
  // an n-ary + or × runs n − 1 times
  const times = op === '+' || op === '*' ? args.length - 1 : 1;
  return inner + (COST[op] ?? 1) * times;
}
/** Each complex op's cost in complex adds (the rest cost 1). */
const COST: Record<string, number> = {
  '*': 2,
  '/': 4,
  cos: 16,
  cosh: 16,
  exp: 11,
  sin: 16,
  sinh: 16,
};

/** Why an iterate fractal breaks addendum 5, if it does. */
function checkIterate(o: Fields, sliders: readonly string[], ranges: Ranges) {
  const plane = ['p', 'i', ...sliders];
  const own = ['z', 'c', 'w', ...plane];
  for (const [key, names] of [
    ['z0', plane],
    ['c', plane],
    ['step', own],
  ] as const) {
    const error =
      checkTree(o[key], names, COMPLEX_ARITY, MAX_COMPLEX_NODES) ??
      checkPowers(o[key] as Tree, ranges);
    if (error) return `"${key}": ${error}`;
  }
  if (!isNumber(o.cycle) || o.cycle <= 0 || o.cycle > MAX_ITERATIONS)
    return `has a cycle that is not above 0 and at most ${MAX_ITERATIONS}`;
  const { stop } = o;
  if (!isFields(stop)) return 'has no stop';
  if ('escape' in stop) {
    if (Object.keys(stop).length !== 1) return 'has a stop of escape and more';
    if (!isNumber(stop.escape) || stop.escape < 2 || stop.escape > MAX_ESCAPE)
      return `has an escape radius outside 2–${MAX_ESCAPE}`;
    if ('degree' in o && !isWhole(o.degree, 2, MAX_EXPONENT, ranges))
      return `has a degree that is not a whole number or a slider within 2–${MAX_EXPONENT}`;
  } else {
    if (
      Object.keys(stop).length !== 2 ||
      (stop.color !== 'angle' && stop.color !== 'count')
    )
      return 'has a stop that is not escape, nor converge with color angle or count';
    const e = stop.converge;
    if (!isNumber(e) || e < MIN_CONVERGE || e > MAX_CONVERGE)
      return `has a converge outside ${MIN_CONVERGE}–${MAX_CONVERGE}`;
    if ('degree' in o) return 'has a degree but converges';
  }
  const work =
    (o.iterations as number) * (stepCost(o.step as Tree, ranges) + LOOP_COST);
  if (work > MAX_GPU_WORK)
    return `has a step and iterations past ${MAX_GPU_WORK} GPU units a pixel`;
}

/** Why a checked complex tree's `^` isn't to a whole exponent, if it isn't. */
function checkPowers(tree: Tree, ranges: Ranges): string | undefined {
  if (!Array.isArray(tree)) return;
  const [op, ...args] = tree;
  if (op === '^' && !isWhole(args[1], 0, MAX_EXPONENT, ranges))
    return `a power is not to a whole number or a slider within 0–${MAX_EXPONENT}`;
  for (const t of args) {
    const error = checkPowers(t as Tree, ranges);
    if (error) return error;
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
  // a number's glyphs count apart
  let glyphBytes = 0;
  const bare = live.map((o) => {
    if (!isFields(o) || !('glyphs' in o)) return o;
    const { glyphs, ...rest } = o;
    glyphBytes += jsonBytes(glyphs);
    return rest;
  });
  if (jsonBytes(sliders) + jsonBytes(bare) > MAX_LIVE_BYTES)
    return `sliders and live take more than ${MAX_LIVE_BYTES} bytes`;
  if (glyphBytes > MAX_GLYPH_BYTES)
    return `numbers' glyphs take more than ${MAX_GLYPH_BYTES} bytes`;
  const names: string[] = [];
  const ranges = new Map<string, Range>();
  for (const [i, s] of sliders.entries()) {
    const error = checkSlider(s, slides);
    if (error) return `slider ${i} ${error}`;
    const { max, min, name } = s as Slider;
    if (names.includes(name)) return `two sliders are named ${name}`;
    names.push(name);
    ranges.set(name, [min, max]);
  }
  const parts = new Set<string>();
  for (const [i, o] of live.entries()) {
    const error = checkObject(o, names, ranges);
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
  const work = (live as Fields[]).reduce((sum, o) => sum + liveWork(o), 0);
  if (work > MAX_WORK)
    return `live objects evaluate more than ${MAX_WORK} tree nodes a move`;
  // a number's outputs: another live object's, of a kind that has them
  for (const [i, o] of (live as LiveObject[]).entries()) {
    if (o.kind !== 'number') continue;
    for (const [name, ref] of Object.entries(o.from ?? {})) {
      const source = live.find(
        (s: LiveObject) =>
          s !== o &&
          s.object === ref.object &&
          (s.part ?? 0) === (ref.part ?? 0)
      ) as LiveObject | undefined;
      if (!source || !OUTPUTS.get(source.kind)?.includes(ref.output))
        return `live object ${i} reads ${name} from no live object with output ${ref.output}`;
    }
  }
}

const nodes = (tree: unknown): number =>
  Array.isArray(tree)
    ? tree.slice(1).reduce((n: number, t) => n + nodes(t), 1)
    : 1;
const sumNodes = (trees: unknown) =>
  (trees as unknown[]).reduce((n: number, t) => n + nodes(t), 0);

/** A checked live object's worst case for one slider move: each tree's
 * nodes times how often its builder evaluates it; a style's trees once per
 * element (a Riemann sum's rectangles, a field's arrows). */
function liveWork(o: Fields): number {
  const cells = (grid: unknown) => (grid as Grid)[0] * (grid as Grid)[1];
  const corners = (grid: unknown) =>
    ((grid as Grid)[0] + 1) * ((grid as Grid)[1] + 1);
  let elements = 1;
  let work = 0;
  switch (o.kind) {
    case 'point':
      work = sumNodes(o.at);
      break;
    case 'graph':
    case 'area':
      work = (o.samples as number) * nodes(o.y);
      break;
    case 'curve':
      work = (o.samples as number) * sumNodes(o.xy);
      break;
    case 'riemann':
      elements = MAX_RECTANGLES;
      work = nodes(o.n) + elements * nodes(o.y);
      break;
    case 'implicit':
      work = IMPLICIT_EVALUATIONS * cells(o.grid) * nodes(o.f);
      break;
    case 'field':
      elements = cells(o.arrows);
      work = elements * (sumNodes(o.uv) + nodes(o.length));
      break;
    case 'stream':
      work = cells(o.lines) * (o.steps as number) * sumNodes(o.uv);
      break;
    case 'surface':
      work = corners(o.grid) * nodes(o.z);
      break;
    case 'surface_uv':
      work = corners(o.grid) * sumNodes(o.xyz);
      break;
    case 'number':
      work = nodes(o.value);
      break;
    case 'lsystem': {
      // its trees once, then each letter of its longest string and each step drawn
      const [longest, steps] = lsystemGrowth(
        o.axiom as string,
        o.rules as Record<string, string>,
        o.max_depth as number
      );
      work =
        nodes(o.depth) +
        nodes(o.angle) +
        nodes(o.step) +
        nodes(o.heading) +
        sumNodes(o.start) +
        longest +
        steps;
      break;
    }
    case 'ifs':
      // its trees once, then each iteration of the chaos game
      work =
        sumNodes((o.maps as unknown[][]).flat()) +
        sumNodes(o.weights) +
        IFS_ITERATION * ((o.skip as number) + (o.points as number));
      break;
    case 'fractal':
      // its trees once a move (a field's f once per pixel, on the GPU)
      work = sumNodes(fractalTrees(o as Fractal));
      break;
    default:
  }
  if (isFields(o.style))
    work += elements * sumNodes(styleTrees(o.style as LiveStyle));
  return work;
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
  | {
      /** An IFS's points, f32 x, y, z each (what the engine's `livePoints`
       * takes); null where no weight is above 0. */
      cloud: (values: ArrayLike<number>) => Float32Array | null;
      kind: 'cloud';
    }
  | {
      /** A fractal's numbers (fractal.ts sends them to its shader): its
       * window, then a julia's c, a newton's coefficients or, for a field
       * or an iterate, every slider's value; null where one isn't finite. */
      fractal: (values: ArrayLike<number>) => Float32Array | null;
      kind: 'fractal';
    }
  | { kind: 'mesh'; mesh: (values: ArrayLike<number>) => LiveMesh }
  | { kind: 'style' };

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

/** Compiles a checked live object over `sliders`; a number reads the
 * outputs of the film's other `live` objects. */
export function liveBuilder(
  object: LiveObject,
  sliders: readonly Slider[],
  live: readonly LiveObject[] = []
): LiveBuild {
  if (object.kind === 'surface' || object.kind === 'surface_uv')
    return meshBuilder(object, sliders);
  if (object.kind === 'style') return { kind: 'style' };
  if (object.kind === 'number') return numberBuilder(object, sliders, live);
  if (object.kind === 'lsystem') return lsystemBuilder(object, sliders);
  if (object.kind === 'ifs') return ifsBuilder(object, sliders);
  if (object.kind === 'fractal') return fractalBuilder(object, sliders);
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
          const values_ = new Float64Array(4 * n);
          const w = (x1 - x0) / n;
          for (let i = 0; i < n; i++) {
            const left = x0 + i * w;
            const right = left + w;
            s[0] = x0 + (i + offset) * w;
            const value = f(s);
            values_.set([i, n, s[0], value], 4 * i);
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
          const elements = { count: n, names: RIEMANN, values: values_ };
          return { elements, points, subpaths };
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
      // 7 corners (x, y) an arrow, and its element's i, x, y and r
      const corners = new Float64Array(14 * nx * ny);
      const vars = new Float64Array(4 * nx * ny);
      return {
        kind: 'path',
        path: (values) => {
          const s = set(values);
          const r = sized.set(values);
          let count = 0;
          // arrows with a length, numbered as the scene numbers them (i, n)
          // though one past FAR isn't drawn
          let index = 0;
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
              index++;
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
              if (!near) continue;
              vars.set([index - 1, x, y, r[0]], 4 * count);
              count++;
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
          const values_ = new Float64Array(5 * count);
          for (let k = 0; k < count; k++)
            values_.set(
              [vars[4 * k], index, ...vars.subarray(4 * k + 1, 4 * k + 4)],
              5 * k
            );
          const elements = { count, names: FIELD, values: values_ };
          return { elements, points, subpaths };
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

/** A fractal's numbers for the sliders' values: its window and its
 * kernel's trees evaluated (a field's and an iterate's trees run on the
 * GPU: every slider's value goes instead). */
function fractalBuilder(
  object: Fractal,
  sliders: readonly Slider[]
): LiveBuild {
  const { set, slot } = slots(sliders);
  // a field's and an iterate's own trees run on the GPU
  const field = object.kernel === 'field' || object.kernel === 'iterate';
  const trees = field ? object.window : fractalTrees(object);
  const evaluate = trees.map((t) => compile(t, slot));
  const out = new Float32Array(evaluate.length + (field ? sliders.length : 0));
  return {
    fractal: (values) => {
      const s = set(values);
      for (const [i, f] of evaluate.entries()) {
        const v = f(s);
        if (!Number.isFinite(v)) return null;
        out[i] = v;
      }
      if (field) out.set(Array.from(values), evaluate.length);
      return out;
    },
    kind: 'fractal',
  };
}

type LSystem = Extract<LiveObject, { kind: 'lsystem' }>;
type Ifs = Extract<LiveObject, { kind: 'ifs' }>;

const NO_PATH: LivePath = {
  points: new Float64Array(0),
  subpaths: new Uint32Array(0),
};

/** An L-system: its string at the depth drawn (each depth's kept once
 * made), walked by the turtle (F and G draw a step, f and g move one, + and
 * - turn by the angle in degrees, | turns round, [ and ] keep and take back
 * its place and heading): a straight cubic a step, a subpath each run of
 * steps without a move or ] between them, a step with an end past FAR left
 * out. Null where the depth has no value; no path where the turtle's numbers
 * have none. */
function lsystemBuilder(
  object: LSystem,
  sliders: readonly Slider[]
): LiveBuild {
  const plain = slots(sliders);
  const depthOf = compile(object.depth, plain.slot);
  const { set, slot } = slots(sliders, 'd');
  const [angleOf, stepOf, headingOf, x0Of, y0Of] = [
    object.angle,
    object.step,
    object.heading,
    ...object.start,
  ].map((t) => compile(t, slot));
  const [ax, bx, cx, ay, by, cy] = object.map;
  const code = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
  const bodies = new Map(
    Object.entries(object.rules).map(([k, body]) => [
      k.charCodeAt(0),
      code(body),
    ])
  );
  const words = [code(object.axiom)];
  const wordAt = (d: number) => {
    for (let k = words.length; k <= d; k++) {
      const last = words[k - 1];
      let n = 0;
      for (const c of last) n += bodies.get(c)?.length ?? 1;
      const next = new Uint8Array(n);
      let i = 0;
      for (const c of last) {
        const body = bodies.get(c);
        if (body) {
          next.set(body, i);
          i += body.length;
        } else next[i++] = c;
      }
      words.push(next);
    }
    return words[d];
  };
  const [F, G, f, g] = [70, 71, 102, 103];
  return {
    kind: 'path',
    path: (values) => {
      const counted = Math.floor(depthOf(plain.set(values)));
      if (!Number.isFinite(counted)) return null;
      const d = Math.min(object.max_depth, Math.max(0, counted));
      const s = set(values);
      s[0] = d;
      const angle = angleOf(s);
      const step = stepOf(s);
      let th = headingOf(s);
      let x = x0Of(s);
      let y = y0Of(s);
      if (![angle, step, th, x, y].every(Number.isFinite)) return NO_PATH;
      const word = wordAt(d);
      let steps = 0;
      for (const c of word) if (c === F || c === G) steps++;
      const points = new Float64Array(12 * steps);
      const subpaths: number[] = [];
      const stack: number[] = [];
      let cubics = 0;
      let first = -1; // the open subpath's first cubic
      const close = () => {
        if (first >= 0 && cubics > first) subpaths.push(first, cubics, 0, 0);
        first = -1;
      };
      for (const c of word) {
        if (c === F || c === G || c === f || c === g) {
          const r = (th * Math.PI) / 180;
          const nx = x + step * Math.cos(r);
          const ny = y + step * Math.sin(r);
          if (c === F || c === G) {
            const X0 = ax * x + bx * y + cx;
            const Y0 = ay * x + by * y + cy;
            const X1 = ax * nx + bx * ny + cx;
            const Y1 = ay * nx + by * ny + cy;
            const near =
              Math.abs(X0) <= FAR &&
              Math.abs(Y0) <= FAR &&
              Math.abs(X1) <= FAR &&
              Math.abs(Y1) <= FAR;
            if (near) {
              if (first < 0) first = cubics;
              line(points, cubics++, X0, Y0, X1, Y1);
            } else close();
          } else close();
          x = nx;
          y = ny;
        } else if (c === 43)
          th += angle; // +
        else if (c === 45)
          th -= angle; // -
        else if (c === 124)
          th += 180; // |
        else if (c === 91)
          stack.push(x, y, th); // [
        else if (c === 93) {
          // ]
          th = stack.pop() ?? th;
          y = stack.pop() ?? y;
          x = stack.pop() ?? x;
          close();
        }
      }
      close();
      return {
        points: points.subarray(0, 12 * cubics),
        subpaths: Uint32Array.from(subpaths),
      };
    },
  };
}

/** An IFS by the chaos game: from (0, 0), each iteration applies the map
 * its weight picks with mulberry32's next number from `seed` (the first
 * whose share of the weights so far is above it), the first `skip` dropped;
 * a point past FAR is left out. */
function ifsBuilder(object: Ifs, sliders: readonly Slider[]): LiveBuild {
  const { set, slot } = slots(sliders);
  const maps = object.maps.flat().map((t) => compile(t, slot));
  const weights = object.weights.map((t) => compile(t, slot));
  const [ax, bx, cx, ay, by, cy] = object.map;
  const k = weights.length;
  const m = new Float64Array(6 * k);
  const cum = new Float64Array(k);
  const out = new Float32Array(3 * object.points);
  return {
    cloud: (values) => {
      const s = set(values);
      for (let i = 0; i < 6 * k; i++) m[i] = maps[i](s);
      let total = 0;
      let last = -1;
      for (let i = 0; i < k; i++) {
        const w = weights[i](s);
        const kept = Number.isFinite(w) && w > 0 ? w : 0;
        total += kept;
        cum[i] = total;
        if (kept > 0) last = i;
      }
      if (!(total > 0)) return null;
      for (let i = 0; i < k; i++) cum[i] /= total;
      let a = object.seed | 0;
      let x = 0;
      let y = 0;
      let n = 0;
      for (let i = 0; i < object.skip + object.points; i++) {
        // mulberry32
        a = (a + 0x6d_2b_79_f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), a | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        const u = ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
        let j = 0;
        while (j < k && !(u < cum[j])) j++;
        const o = 6 * (j < k ? j : last);
        const nx = m[o] * x + m[o + 1] * y + m[o + 4];
        y = m[o + 2] * x + m[o + 3] * y + m[o + 5];
        x = nx;
        if (i < object.skip) continue;
        const X = ax * x + bx * y + cx;
        const Y = ay * x + by * y + cy;
        if (!(Math.abs(X) <= FAR && Math.abs(Y) <= FAR)) continue;
        out[3 * n] = X;
        out[3 * n + 1] = Y;
        out[3 * n + 2] = 0;
        n++;
      }
      return out.subarray(0, 3 * n);
    },
    kind: 'cloud',
  };
}

/** Another live object's output for the sliders' values, as a number reads
 * it: an area's signed size (trapezoids over its samples, each pair of
 * finite ones), a Riemann sum's (each rectangle's width times its finite
 * value), a point's x or y; in math units. */
function outputBuilder(
  ref: LiveRef,
  sliders: readonly Slider[],
  live: readonly LiveObject[]
): (values: ArrayLike<number>) => number {
  const source = live.find(
    (o) => o.object === ref.object && (o.part ?? 0) === (ref.part ?? 0)
  );
  if (source?.kind === 'point') {
    const { set, slot } = slots(sliders);
    const f = compile(source.at[ref.output === 'x' ? 0 : 1], slot);
    return (values) => f(set(values));
  }
  if (source?.kind === 'area' || source?.kind === 'riemann') {
    const { set, slot } = slots(sliders, 'x');
    const f = compile(source.y, slot);
    const [x0, x1] = source.x;
    if (source.kind === 'area') {
      const n = source.samples;
      const dx = (x1 - x0) / (n - 1);
      return (values) => {
        const s = set(values);
        let sum = 0;
        let last = Number.NaN;
        for (let i = 0; i < n; i++) {
          s[0] = x0 + ((x1 - x0) * i) / (n - 1);
          const y = f(s);
          if (Number.isFinite(y) && Number.isFinite(last))
            sum += ((last + y) / 2) * dx;
          last = y;
        }
        return sum;
      };
    }
    const count = compile(source.n, slot);
    const offset = { left: 0, mid: 0.5, right: 1 }[source.rule];
    return (values) => {
      const s = set(values);
      const counted = Math.floor(count(s));
      if (!Number.isFinite(counted)) return Number.NaN;
      const n = Math.min(MAX_RECTANGLES, Math.max(1, counted));
      const w = (x1 - x0) / n;
      let sum = 0;
      for (let i = 0; i < n; i++) {
        s[0] = x0 + (i + offset) * w;
        const y = f(s);
        if (Number.isFinite(y)) sum += y * w;
      }
      return sum;
    };
  }
  throw new Error(`no live object has output ${ref.output}`);
}

/** A tie past the kept digits; where commas go; a number rounded to zero. */
const TIE = /^50*$/;
const THOUSANDS = /\B(?=(\d{3})+$)/g;
const ZEROS = /^0*$/;

/** `v` written as Python's `format(v, "z,.{digits}f")` writes it (with `+`
 * when `sign`, the commas when `commas`): the exact binary value rounded
 * half to even; none past MAX_TEXT characters or not finite. */
export function numberText(
  v: number,
  digits: number,
  sign: boolean,
  commas: boolean
): string | null {
  if (!Number.isFinite(v) || Math.abs(v) >= 1e15) return null;
  // toFixed(100) is the exact expansion for every value that can round to
  // a nonzero digit here; it rounds only far past a tie
  const exact = Math.abs(v).toFixed(100);
  const dot = exact.indexOf('.');
  const kept = exact.slice(0, dot) + exact.slice(dot + 1, dot + 1 + digits);
  const rest = exact.slice(dot + 1 + digits);
  const half = TIE.test(rest);
  const last = Number(kept.at(-1));
  const up = rest[0] > '5' || (rest[0] === '5' && !half) || (half && last % 2);
  let whole = kept;
  if (up) {
    const d = [...kept];
    let k = d.length - 1;
    while (k >= 0 && d[k] === '9') d[k--] = '0';
    if (k < 0) d.unshift('1');
    else d[k] = String(Number(d[k]) + 1);
    whole = d.join('');
  }
  const int = whole.slice(0, whole.length - digits) || '0';
  const frac = whole.slice(whole.length - digits);
  const grouped = commas ? int.replace(THOUSANDS, ',') : int;
  const zero = ZEROS.test(whole);
  const signed = v < 0 && !zero ? '-' : sign ? '+' : '';
  const text = signed + grouped + (digits ? `.${frac}` : '');
  return text.length > MAX_TEXT ? null : text;
}

/** A number's characters laid out as ManimGX's `DecimalNumber` does: each
 * glyph's box `gap` after the last, bottoms aligned; a minus with its top at
 * the next character's middle, a comma half its height down; then the box's
 * `edge` point moved to `anchor`. One path of every glyph's subpaths. */
export function numberPath(
  object: Extract<LiveObject, { kind: 'number' }>,
  text: string
): LivePath | null {
  const { anchor, edge, gap, glyphs } = object;
  const chars = [...text].map((c) => glyphs[c]);
  if (chars.some((g) => !g)) return null;
  const placed = chars as Glyph[];
  const lefts: number[] = [];
  const bottoms: number[] = [];
  let x = 0;
  for (const [k, g] of placed.entries()) {
    lefts.push(x);
    x += g.box[0] + gap;
    const c = text[k];
    const next = placed[k + 1];
    bottoms.push(
      c === '-' && next
        ? next.box[1] / 2 - g.box[1]
        : c === ','
          ? -g.box[1] / 2
          : 0
    );
  }
  let [x0, y0, x1, y1] = [
    Number.POSITIVE_INFINITY,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
  ];
  for (const [k, g] of placed.entries()) {
    x0 = Math.min(x0, lefts[k]);
    y0 = Math.min(y0, bottoms[k]);
    x1 = Math.max(x1, lefts[k] + g.box[0]);
    y1 = Math.max(y1, bottoms[k] + g.box[1]);
  }
  const at = (e: number, lo: number, hi: number) =>
    e < 0 ? lo : e > 0 ? hi : (lo + hi) / 2;
  const dx = anchor[0] - at(edge[0], x0, x1);
  const dy = anchor[1] - at(edge[1], y0, y1);
  let cubics = 0;
  let runs = 0;
  for (const g of placed) {
    cubics += g.points.length / 8;
    runs += g.subpaths.length / 3;
  }
  const points = new Float64Array(12 * cubics);
  const subpaths = new Uint32Array(4 * runs);
  let c = 0;
  let r = 0;
  for (const [k, g] of placed.entries()) {
    const ox = lefts[k] + dx;
    const oy = bottoms[k] + dy;
    for (let i = 0; i < g.points.length; i += 2) {
      points[c * 12 + (i / 2) * 3] = g.points[i] + ox;
      points[c * 12 + (i / 2) * 3 + 1] = g.points[i + 1] + oy;
    }
    for (let i = 0; i < g.subpaths.length; i += 3)
      subpaths.set(
        [c + g.subpaths[i], c + g.subpaths[i + 1], g.subpaths[i + 2], 0],
        4 * r++
      );
    c += g.points.length / 8;
  }
  return { points, subpaths };
}

function numberBuilder(
  object: Extract<LiveObject, { kind: 'number' }>,
  sliders: readonly Slider[],
  live: readonly LiveObject[]
): LiveBuild {
  const from = Object.entries(object.from ?? {});
  const outputs = from.map(([, ref]) => outputBuilder(ref, sliders, live));
  const { set, slot } = slots(sliders, ...from.map(([name]) => name));
  const value = compile(object.value, slot);
  const { commas, digits, sign } = object;
  let shown: string | null = null;
  let path: LivePath | null = null;
  return {
    kind: 'path',
    path: (values) => {
      const s = set(values);
      for (const [k, output] of outputs.entries()) s[k] = output(values);
      const text = numberText(value(s), digits, sign, commas);
      if (text === null) return null;
      // the same text: the same path
      if (text !== shown) [shown, path] = [text, numberPath(object, text)];
      return path;
    },
  };
}

/** The sliders a live object's drawing reads: its trees', and a number's
 * sources' too. */
export function liveReads(
  object: LiveObject,
  live: readonly LiveObject[]
): Set<string> {
  const trees = (o: LiveObject): Tree[] => {
    switch (o.kind) {
      case 'point':
        return o.at;
      case 'curve':
        return o.xy;
      case 'riemann':
        return [o.n, o.y];
      case 'implicit':
        return [o.f];
      case 'field':
        return [...o.uv, o.length];
      case 'stream':
        return o.uv;
      case 'surface':
        return [o.z];
      case 'surface_uv':
        return o.xyz;
      case 'style':
        return [];
      case 'lsystem':
        return [o.depth, o.angle, o.step, o.heading, ...o.start];
      case 'ifs':
        return [...o.maps.flat(), ...o.weights];
      case 'fractal':
        return fractalTrees(o);
      case 'number':
        return [
          o.value,
          ...Object.values(o.from ?? {}).flatMap((ref) => {
            const source = live.find(
              (s) =>
                s.object === ref.object && (s.part ?? 0) === (ref.part ?? 0)
            );
            return source ? trees(source) : [];
          }),
        ];
      default:
        return [o.y];
    }
  };
  return treeNames(trees(object));
}

/** A fractal's trees: its window and its kernel's own. */
function fractalTrees(o: Fractal): Tree[] {
  const own =
    o.kernel === 'julia'
      ? o.c
      : o.kernel === 'newton'
        ? o.coefficients.flat()
        : o.kernel === 'field'
          ? [o.f]
          : o.kernel === 'iterate'
            ? [o.z0, o.c, o.step, ...(o.degree === undefined ? [] : [o.degree])]
            : [];
  return [...o.window, ...own];
}

/** The names `trees` read. */
function treeNames(trees: readonly Tree[]): Set<string> {
  const names = new Set<string>();
  const walk = (tree: Tree) => {
    if (typeof tree === 'string') names.add(tree);
    else if (Array.isArray(tree))
      for (const t of tree.slice(1)) walk(t as Tree);
  };
  for (const tree of trees) walk(tree);
  return names;
}

/** A style's trees, every one. */
function styleTrees(style: LiveStyle): Tree[] {
  const color = (c: LiveColor | undefined): Tree[] =>
    c === undefined ? [] : Array.isArray(c) ? c : [c.t];
  return [
    ...color(style.fill),
    ...color(style.stroke),
    ...[style.fill_opacity, style.stroke_opacity, style.stroke_width].filter(
      (t): t is Tree => t !== undefined
    ),
  ];
}

/** The names a style reads. */
export function styleReads(style: LiveStyle): Set<string> {
  return treeNames(styleTrees(style));
}

// ManimGX's OKLab (drawing/paint.py: sRGB → linear → LMS → cube root → Lab)
const LMS = [
  [0.412_221_470_8, 0.536_332_536_3, 0.051_445_992_9],
  [0.211_903_498_2, 0.680_699_545_1, 0.107_396_956_6],
  [0.088_302_461_9, 0.281_718_837_6, 0.629_978_700_5],
];
const LAB = [
  [0.210_454_255_3, 0.793_617_785, -0.004_072_046_8],
  [1.977_998_495_1, -2.428_592_205, 0.450_593_709_9],
  [0.025_904_037_1, 0.782_771_766_2, -0.808_675_766],
];
function inverse3(m: number[][]): number[][] {
  const [[a, b, c], [d, e, f], [g, h, i]] = m;
  const det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
  return [
    [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
    [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
    [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
  ];
}
const LMS_INV = inverse3(LMS);
const LAB_INV = inverse3(LAB);
const times = (m: number[][], v: readonly number[]) =>
  m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);

export function toOklab(rgb: readonly number[]): number[] {
  const linear = rgb.map((c) =>
    c <= 0.040_45 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  );
  return times(LAB, times(LMS, linear).map(Math.cbrt));
}

export function fromOklab(lab: readonly number[]): number[] {
  const linear = times(
    LMS_INV,
    times(LAB_INV, lab).map((c) => c ** 3)
  ).map((c) => Math.min(1, Math.max(0, c)));
  return linear.map((c) =>
    c <= 0.003_130_8 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055
  );
}

/** A gradient's colour at t (clamped to 0–1): between the two stops on
 * either side, as ManimGX's `color_gradient` (OKLab) or its fields'
 * `pos_to_rgb` (sRGB) place them. */
export function gradientAt(
  stops: readonly (readonly number[])[],
  mix: 'oklab' | 'srgb',
  t: number
): number[] {
  const p = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const k = Math.min(Math.floor(p), stops.length - 2);
  const a = p - k;
  const [from, to] = [stops[k], stops[k + 1]];
  if (a <= 0) return [...from];
  if (a >= 1) return [...to];
  if (mix === 'srgb' || from.every((c, i) => c === to[i]))
    return from.map((c, i) => c + (to[i] - c) * a);
  const [la, lb] = [toOklab(from), toOklab(to)];
  return fromOklab(la.map((c, i) => c * (1 - a) + lb[i] * a));
}

/** A style compiled: `uniform` the values `liveStyle` takes for what reads
 * no element variable (NaN for the rest and what it doesn't set), `rows` the
 * `liveColors` fill and stroke rows, one per element, for what does. */
export interface StyleBuild {
  perElement: boolean;
  rows: (
    values: ArrayLike<number>,
    elements: LiveElements
  ) => { fill: Float32Array; stroke: Float32Array };
  uniform: (values: ArrayLike<number>) => Float32Array;
}

const unit = (v: number) =>
  Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : Number.NaN;

/** Compiles a checked style of a live object of `kind` over `sliders`. */
export function styleBuilder(
  style: LiveStyle,
  kind: LiveObject['kind'],
  sliders: readonly Slider[]
): StyleBuild {
  const own = ELEMENTS.get(kind) ?? [];
  const { set, slot } = slots(sliders, ...own);
  const element = (trees: Tree[]) => {
    const names = treeNames(trees);
    return own.some((v) => names.has(v));
  };
  type Rgb = (s: Float64Array) => number[];
  const color = (c: LiveColor | undefined): Rgb | null => {
    if (c === undefined) return null;
    if (Array.isArray(c)) {
      const fs = c.map((t) => compile(t, slot));
      return (s) => fs.map((f) => unit(f(s)));
    }
    const t = compile(c.t, slot);
    return (s) => {
      const at = t(s);
      return Number.isFinite(at)
        ? gradientAt(c.stops, c.mix, at)
        : [Number.NaN, Number.NaN, Number.NaN];
    };
  };
  const opacity = (t: Tree | undefined) => {
    if (t === undefined) return null;
    const f = compile(t, slot);
    return (s: Float64Array) => unit(f(s));
  };
  const keys = {
    fill: color(style.fill),
    fillOpacity: opacity(style.fill_opacity),
    stroke: color(style.stroke),
    strokeOpacity: opacity(style.stroke_opacity),
  };
  const per = {
    fill: style.fill !== undefined && element(styleTrees({ fill: style.fill })),
    fillOpacity:
      style.fill_opacity !== undefined && element([style.fill_opacity]),
    stroke:
      style.stroke !== undefined &&
      element(styleTrees({ stroke: style.stroke })),
    strokeOpacity:
      style.stroke_opacity !== undefined && element([style.stroke_opacity]),
  };
  const width =
    style.stroke_width === undefined ? null : compile(style.stroke_width, slot);
  const perElement = Object.values(per).some(Boolean);
  const out = new Float32Array(9);
  // one paint's RGBA into `into` at `at`, each part only where `take` says
  const paint = (
    s: Float64Array,
    into: Float32Array,
    at: number,
    rgb: Rgb | null,
    alpha: ((s: Float64Array) => number) | null,
    takeRgb: boolean,
    takeAlpha: boolean
  ) => {
    const c = rgb && takeRgb ? rgb(s) : null;
    for (let i = 0; i < 3; i++) into[at + i] = c ? c[i] : Number.NaN;
    into[at + 3] = alpha && takeAlpha ? alpha(s) : Number.NaN;
  };
  let fill = new Float32Array(0);
  let stroke = new Float32Array(0);
  return {
    perElement,
    rows: (values, elements) => {
      const s = set(values);
      const n = elements.count;
      const stride = elements.names.length;
      if (fill.length !== 4 * n) {
        fill = new Float32Array(4 * n);
        stroke = new Float32Array(4 * n);
      }
      for (let k = 0; k < n; k++) {
        for (const [j, name] of elements.names.entries())
          s[own.indexOf(name)] = elements.values[k * stride + j];
        paint(
          s,
          fill,
          4 * k,
          keys.fill,
          keys.fillOpacity,
          per.fill,
          per.fillOpacity
        );
        paint(
          s,
          stroke,
          4 * k,
          keys.stroke,
          keys.strokeOpacity,
          per.stroke,
          per.strokeOpacity
        );
      }
      return { fill, stroke };
    },
    uniform: (values) => {
      const s = set(values);
      paint(
        s,
        out,
        0,
        keys.fill,
        keys.fillOpacity,
        !per.fill,
        !per.fillOpacity
      );
      paint(
        s,
        out,
        4,
        keys.stroke,
        keys.strokeOpacity,
        !per.stroke,
        !per.strokeOpacity
      );
      // ManimGX's widths are hundredths of a scene unit
      const w = width ? width(s) : Number.NaN;
      out[8] = Number.isFinite(w) ? Math.max(0, w) / 100 : Number.NaN;
      return out;
    },
  };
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
