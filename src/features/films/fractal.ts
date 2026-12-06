/**
 * Fractals (the live format's addendums 4 and 5): Capy generates a preset
 * kernel's WGSL, or an iterate kernel's from the film's complex trees
 * (authors never ship shaders), and draws it on a WebGPU canvas laid over the
 * film's box. The film's own frame shows under it until a slider moves, and
 * again where WebGPU is missing or its device is lost.
 */

import type { Fractal, Slider, Tree } from './live';

/** An iterating kernel's iterations while a slider moves, and how long after
 * the last move it refines to its full count (pending Epo's sign-off). */
export const DRAG_ITERATIONS = 100;
export const SETTLE_MS = 150;
/** A refinement's first batch of iterations (unless it continues a drag
 * draw), and the GPU time each later batch is sized to (pending Epo's
 * sign-off). */
export const FIRST_BATCH = 10;
export const BATCH_MS = 40;
/** A batch takes at most this many times the last one's iterations, so one
 * quick measurement can't make the next batch long. */
const GROWTH = 4;

/** The shader's numbers: the window, then the kernel's (live.ts
 * `fractalBuilder`): a julia's c, a newton's 3–9 coefficient pairs, a
 * field's or an iterate's 8 sliders at most. */
const PARAMS = 20;
const UNIFORM_BYTES = 32 + 4 * PARAMS;
/** GPUBufferUsage's and GPUShaderStage's values (the DOM types lack them). */
const UNIFORM = 0x40;
const STORAGE = 0x80;
const COPY_DST = 0x08;
const FRAGMENT = 0x2;
const COMPUTE = 0x4;
/** The advance step's workgroup: 8 × 8 pixels. */
const GROUP = 8;

const ONE: Record<string, string> = {
  abs: 'abs',
  acos: 'acos',
  asin: 'asin',
  atan: 'atan',
  ceil: 'ceil',
  cos: 'cos',
  cosh: 'cosh',
  exp: 'exp',
  floor: 'floor',
  ln: 'log',
  sign: 'sign',
  sin: 'sin',
  sinh: 'sinh',
  sqrt: 'sqrt',
  tan: 'tan',
  tanh: 'tanh',
};
const TWO: Record<string, string> = {
  atan2: 'atan2',
  max: 'max',
  min: 'min',
  pow: 'pw',
};
const CONSTANT: Record<string, number> = { e: Math.E, pi: Math.PI };

const FLOAT = /[.e]/;

/** The largest finite f32: WGSL refuses a literal past it. */
const F32_MAX = 3.402_823_466_385_288_6e38;

/** WGSL's spelling of a finite number (always a float literal), kept to
 * f32's range: the kernel runs in f32, where that is the nearest value. */
function literal(v: number) {
  const s = String(Math.min(F32_MAX, Math.max(-F32_MAX, v)));
  return FLOAT.test(s) ? s : `${s}.0`;
}

/** A checked tree in x, y and the sliders as a WGSL f32 expression. Its
 * numbers become `let`s, never constants: WGSL refuses a constant expression
 * that overflows or leaves a function's domain, where the page wants a value
 * that is not finite (drawn `inside`). */
export function wgslTree(tree: Tree, sliders: readonly Slider[]) {
  const lets: string[] = [];
  const number = (v: number) => {
    lets.push(`let k${lets.length}: f32 = ${literal(v)};`);
    return `k${lets.length - 1}`;
  };
  const walk = (t: Tree): string => {
    if (typeof t === 'number') return number(t);
    if (typeof t === 'string') {
      if (t === 'x' || t === 'y') return t;
      if (t in CONSTANT) return number(CONSTANT[t] ?? 0);
      const k = sliders.findIndex((s) => s.name === t);
      if (k < 0) throw new Error(`"${t}" is not a variable there`);
      return `param(${k + 4}u)`;
    }
    const [op, ...rest] = t;
    const args = rest.map(walk);
    switch (op) {
      case '+':
      case '*':
        return `(${args.join(` ${op} `)})`;
      case '-':
      case '/':
        return `(${args[0]} ${op} ${args[1]})`;
      case '^':
        return `pw(${args[0]}, ${args[1]})`;
      case 'neg':
        return `(-${args[0]})`;
      case 'log':
        return `(log(${args[0]}) * 0.4342944819032518)`;
    }
    const name = ONE[op] ?? TWO[op];
    if (!name) throw new Error(`"${op}" is not an op`);
    return `${name}(${args.join(', ')})`;
  };
  const expression = walk(tree);
  return { expression, lets: lets.join('\n  ') };
}

/** WGSL's complex functions an iterate kernel's trees call (vec2f re, im). */
const COMPLEX_CALLS: Record<string, string> = {
  abs: 'cabs',
  conj: 'conj',
  cos: 'ccos',
  cosh: 'ccosh',
  exp: 'cexp',
  im: 'cim',
  re: 'cre',
  sin: 'csin',
  sinh: 'csinh',
};

/** The helpers `wgslComplex`'s expressions call. */
const COMPLEX_HELPERS = `fn cdiv(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x + a.y * b.y, a.y * b.x - a.x * b.y) / dot(b, b); }
fn cabs(a: vec2f) -> vec2f { return vec2f(length(a), 0.0); }
fn conj(a: vec2f) -> vec2f { return vec2f(a.x, -a.y); }
fn cre(a: vec2f) -> vec2f { return vec2f(a.x, 0.0); }
fn cim(a: vec2f) -> vec2f { return vec2f(a.y, 0.0); }
fn cexp(a: vec2f) -> vec2f { return exp(a.x) * vec2f(cos(a.y), sin(a.y)); }
fn csin(a: vec2f) -> vec2f { return vec2f(sin(a.x) * cosh(a.y), cos(a.x) * sinh(a.y)); }
fn ccos(a: vec2f) -> vec2f { return vec2f(cos(a.x) * cosh(a.y), -sin(a.x) * sinh(a.y)); }
fn csinh(a: vec2f) -> vec2f { return vec2f(sinh(a.x) * cos(a.y), cosh(a.x) * sin(a.y)); }
fn ccosh(a: vec2f) -> vec2f { return vec2f(cosh(a.x) * cos(a.y), sinh(a.x) * sin(a.y)); }
// square and multiply, as the exporter's numpy picture does (a plain loop of
// n multiplications cost several times this on an M1)
fn cpow(a: vec2f, n: i32) -> vec2f {
  var r = vec2f(1.0, 0.0);
  var b = a;
  var k = n;
  loop {
    if ((k & 1) != 0) { r = cmul(r, b); }
    k = k >> 1u;
    if (k == 0) { break; }
    b = cmul(b, b);
  }
  return r;
}
// not finite (all exponent bits set): read from the bits, which no compiler
// may assume away as it may a NaN comparison
fn bad(v: f32) -> bool { return (bitcast<u32>(v) & 0x7f800000u) == 0x7f800000u; }`;

function sliderParam(name: string, sliders: readonly Slider[]) {
  const k = sliders.findIndex((s) => s.name === name);
  if (k < 0) throw new Error(`"${name}" is not a variable there`);
  return `param(${k + 4}u)`;
}

/** A whole number or a slider (rounded, ties to even as numpy) as a WGSL
 * i32. */
function wgslWhole(v: number | string, sliders: readonly Slider[]) {
  if (typeof v === 'number') return `${v}`;
  return `i32(round(${sliderParam(v, sliders)}))`;
}

/** A checked complex tree (addendum 5) as a WGSL vec2f expression over z,
 * c, w, p and the sliders (read as x + 0i); numbers are `let`s named from
 * `prefix`, as in `wgslTree`. `^` is to a whole number or a rounded slider,
 * run as a loop. */
export function wgslComplex(
  tree: Tree,
  sliders: readonly Slider[],
  prefix: string
) {
  const lets: string[] = [];
  const number = (re: number, im = 0) => {
    const name = `${prefix}${lets.length}`;
    lets.push(`let ${name} = vec2f(${literal(re)}, ${literal(im)});`);
    return name;
  };
  const walk = (t: Tree): string => {
    if (typeof t === 'number') return number(t);
    if (typeof t === 'string') {
      if (t === 'z' || t === 'c' || t === 'w' || t === 'p') return t;
      if (t === 'i') return number(0, 1);
      if (t in CONSTANT) return number(CONSTANT[t] ?? 0);
      return `vec2f(${sliderParam(t, sliders)}, 0.0)`;
    }
    const [op, ...rest] = t;
    if (op === '^')
      return `cpow(${walk(rest[0] as Tree)}, ${wgslWhole(rest[1] as number | string, sliders)})`;
    const args = rest.map(walk);
    switch (op) {
      case '+':
        return `(${args.join(' + ')})`;
      case '-':
        return `(${args[0]} - ${args[1]})`;
      case '*':
        return args.reduce((a, b) => `cmul(${a}, ${b})`);
      case '/':
        return `cdiv(${args[0]}, ${args[1]})`;
      case 'neg':
        return `(-${args[0]})`;
    }
    const name = COMPLEX_CALLS[op];
    if (!name) throw new Error(`"${op}" is not a complex op`);
    return `${name}(${args[0]})`;
  };
  const expression = walk(tree);
  return { expression, lets: lets.join('\n  ') };
}

const vec3 = ([r, g, b]: readonly number[]) =>
  `vec3f(${literal(r ?? 0)}, ${literal(g ?? 0)}, ${literal(b ?? 0)})`;

/** Whether a complex tree reads `name`. */
function reads(tree: Tree, name: string): boolean {
  return Array.isArray(tree)
    ? tree.slice(1).some((t) => reads(t as Tree, name))
    : tree === name;
}

/** The bytes a pixel's refinement state takes in each storage buffer: its
 * status (u32), its z (vec2f; the colour parameter once coloured) and, for an
 * iterate whose step reads it, its w. None for a field (one draw). */
export function stateBytes(object: Fractal) {
  if (object.kernel === 'field') return [];
  return object.kernel === 'iterate' && reads(object.step, 'w')
    ? [4, 8, 8]
    : [4, 8];
}

/** An iterating kernel's part of the advance step: `setup` once per batch
 * (from p), `start` before the first iteration, `step` the loop's body over
 * iteration i, which ends a pixel with `coloured` or `inside`. */
interface Iterating {
  setup: string;
  start: string;
  step: string;
}

const COLOURED = (t: string) => `{ coloured(px, ${t}); return; }`;
const INSIDE_NOW = '{ inside(px); return; }';

/** An iterate kernel (addendum 5): z = z0(p), c = c(p), w = 0, then w ← z
 * and z ← step until it escapes (tested first, a z that isn't finite
 * counting as escaped) or converges (a z that isn't finite is inside). */
function iterateKernel(
  object: Extract<Fractal, { kernel: 'iterate' }>,
  sliders: readonly Slider[]
): Iterating {
  const z0 = wgslComplex(object.z0, sliders, 'a');
  const c = wgslComplex(object.c, sliders, 'b');
  const step = wgslComplex(object.step, sliders, 'k');
  const { degree, stop } = object;
  const cycle = literal(object.cycle);
  const w = reads(object.step, 'w');
  const setup = `
  ${z0.lets}
  ${c.lets}
  ${step.lets}
  let c = ${c.expression};`;
  const start = `z = ${z0.expression};${w ? ' w = vec2f(0.0);' : ''}`;
  const keep = w ? '\n    w = z;' : '';
  if ('escape' in stop) {
    const r = stop.escape;
    const count =
      degree === undefined
        ? 'f32(i)'
        : `f32(i) + 1.0 - log(0.5 * log(r2) / ${literal(Math.log(r))}) / log(f32(${wgslWhole(degree, sliders)}))`;
    return {
      setup,
      start,
      step: `
    let r2 = dot(z, z);
    if (bad(r2)) ${COLOURED(`f32(i) / ${cycle}`)}
    if (r2 > ${literal(r * r)}) ${COLOURED(`(${count}) / ${cycle}`)}
    let next = ${step.expression};${keep}
    z = next;`,
    };
  }
  const color =
    stop.color === 'angle'
      ? 'atan2(z.y, z.x) / 6.283185307179586'
      : `f32(i) / ${cycle}`;
  return {
    setup,
    start,
    step: `
    let next = ${step.expression};
    let s = next - z;${keep}
    z = next;
    let d = dot(s, s);
    if (bad(d) || bad(dot(z, z))) ${INSIDE_NOW}
    if (d < ${literal(stop.converge)}) ${COLOURED(color)}`,
  };
}

/** An iterating kernel's setup, start and loop body. */
function iterating(
  object: Exclude<Fractal, { kernel: 'field' }>,
  sliders: readonly Slider[]
): Iterating {
  switch (object.kernel) {
    case 'mandelbrot':
    case 'julia': {
      const julia = object.kernel === 'julia';
      return {
        setup: `
  let c = ${julia ? 'vec2f(param(4u), param(5u))' : 'p'};`,
        start: `z = ${julia ? 'p' : 'vec2f(0.0)'};`,
        step: `
    let r2 = dot(z, z);
    if (r2 > 256.0) {
      let nu = f32(i) + 1.0 - log(0.5 * log(r2) / log(16.0)) / log(${literal(object.power)});
      ${COLOURED(`nu / ${literal(object.cycle)}`)}
    }
    var w = z;
    for (var k = 1; k < ${object.power}; k++) { w = cmul(w, z); }
    z = w + c;`,
      };
    }
    case 'newton': {
      const n = object.coefficients.length;
      return {
        setup: '',
        start: 'z = p;',
        step: `
    var q = vec2f(param(4u), param(5u));
    var dq = vec2f(0.0);
    for (var k = 1u; k < ${n}u; k++) {
      dq = cmul(dq, z) + q;
      q = cmul(q, z) + vec2f(param(4u + 2u * k), param(5u + 2u * k));
    }
    let d = dot(dq, dq);
    if (d == 0.0) ${INSIDE_NOW}
    let s = vec2f(q.x * dq.x + q.y * dq.y, q.y * dq.x - q.x * dq.y) / d;
    z = z - s;
    if (dot(s, s) < 1e-10) ${COLOURED('atan2(z.y, z.x) / 6.283185307179586')}`,
      };
    }
    case 'iterate':
      return iterateKernel(object, sliders);
  }
}

/** An iterating kernel's two steps over its pixels' state: `advance` (a
 * compute pass) gives each pixel still running iterations [u.size.z,
 * u.size.w) and keeps its z (and w), or ends it coloured (its colour
 * parameter kept in z.x) or inside; `fs` draws the canvas from the state, a
 * pixel still running as inside for now. */
function refined(
  object: Exclude<Fractal, { kernel: 'field' }>,
  sliders: readonly Slider[]
) {
  const { setup, start, step } = iterating(object, sliders);
  const w = stateBytes(object).length > 2;
  return `@group(0) @binding(1) var<storage, read_write> status: array<u32>;
@group(0) @binding(2) var<storage, read_write> zs: array<vec2f>;
${w ? '@group(0) @binding(3) var<storage, read_write> ws: array<vec2f>;\n' : ''}const RUNNING = 0u;
const COLOURED = 1u;
const INSIDE_SET = 2u;

fn coloured(px: u32, t: f32) { zs[px] = vec2f(t, 0.0); status[px] = COLOURED; }
fn inside(px: u32) { status[px] = INSIDE_SET; }

@compute @workgroup_size(${GROUP}, ${GROUP})
fn advance(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2u(u.size.xy);
  if (id.x >= size.x || id.y >= size.y) { return; }
  let px = id.y * size.x + id.x;
  if (status[px] != RUNNING) { return; }
  let p = point(vec2f(id.xy) + 0.5);${setup}
  let i0 = i32(u.size.z);
  let i1 = i32(u.size.w);
  var z = zs[px];${w ? '\n  var w = ws[px];' : ''}
  if (i0 == 0) { ${start} }
  for (var i = i0; i < i1; i++) {${step}
  }
  if (i1 >= ${object.iterations}) ${INSIDE_NOW}
  zs[px] = z;${w ? '\n  ws[px] = w;' : ''}
}

@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let px = u32(at.y) * u32(u.size.x) + u32(at.x);
  if (status[px] == COLOURED) { return vec4f(cyclic(zs[px].x), 1.0); }
  return vec4f(INSIDE, 1.0);
}`;
}

/** A field's one draw: each pixel's value coloured linearly. */
function field(
  object: Extract<Fractal, { kernel: 'field' }>,
  sliders: readonly Slider[]
) {
  const { expression, lets } = wgslTree(object.f, sliders);
  const [lo, hi] = object.range;
  return `fn kernel(p: vec2f) -> vec3f {
  let x = p.x;
  let y = p.y;
  ${lets}
  let v = ${expression};
  if (bad(v)) { return INSIDE; }
  return linear((v - ${literal(lo)}) / ${literal(hi - lo)});
}

@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  return vec4f(kernel(point(at.xy)), 1.0);
}`;
}

/** The whole shader: a triangle over the canvas, each pixel's point in the
 * plane (its middle, the top row the window's top edge); a field's kernel
 * drawn at once, an iterating kernel's `advance` and colour steps (`refined`). */
export function fractalShader(object: Fractal, sliders: readonly Slider[]) {
  const k = object.colors.length;
  return `struct U { size: vec4f, window: vec4f, p: array<vec4f, ${PARAMS / 4}> }
@group(0) @binding(0) var<uniform> u: U;
var<private> COLORS: array<vec3f, ${k}> = array<vec3f, ${k}>(${object.colors.map(vec3).join(', ')});
const INSIDE = ${vec3(object.inside)};

fn param(i: u32) -> f32 { return u.p[(i - 4u) / 4u][(i - 4u) % 4u]; }
fn cmul(a: vec2f, b: vec2f) -> vec2f { return vec2f(a.x * b.x - a.y * b.y, a.x * b.y + a.y * b.x); }
${COMPLEX_HELPERS}
fn pw(a: f32, b: f32) -> f32 {
  if (b == 0.0) { return 1.0; }
  if (a < 0.0 && b == floor(b)) {
    let r = pow(-a, b);
    return select(r, -r, fract(b * 0.5) != 0.0);
  }
  return pow(a, b);
}
fn cyclic(t: f32) -> vec3f {
  let s = fract(t) * ${k}.0;
  let i = min(u32(floor(s)), ${k - 1}u);
  return mix(COLORS[i], COLORS[(i + 1u) % ${k}u], s - f32(i));
}
fn linear(t: f32) -> vec3f {
  let s = clamp(t, 0.0, 1.0) * ${k - 1}.0;
  let i = min(u32(floor(s)), ${k - 2}u);
  return mix(COLORS[i], COLORS[i + 1u], s - f32(i));
}
fn point(at: vec2f) -> vec2f {
  let w = u.window;
  return vec2f(w.x + at.x * (w.y - w.x) / u.size.x, w.w - at.y * (w.w - w.z) / u.size.y);
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let corner = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corner[i], 0.0, 1.0);
}

${object.kernel === 'field' ? field(object, sliders) : refined(object, sliders)}
`;
}

interface Gpu {
  /** The advance step; none for a field. */
  advance: GPUComputePipeline | null;
  colour: GPURenderPipeline;
  context: GPUCanvasContext;
  device: GPUDevice;
  layout: GPUBindGroupLayout;
  uniforms: GPUBuffer;
}

/** Where and what to draw: the box's place over the film canvas in CSS
 * pixels [left, top, width, height], its size in pixels, the kernel's
 * numbers. */
export interface FractalDraw {
  numbers: Float32Array;
  pixels: [number, number];
  rect: [number, number, number, number];
}

/** The next batch's iterations: `last`'s, scaled to take `BATCH_MS` at the
 * `ms` it took, at least 1 and at most `GROWTH` times as many. */
export function nextBatch(last: number, ms: number) {
  const sized = Math.round((last * BATCH_MS) / Math.max(ms, 1));
  return Math.max(1, Math.min(last * GROWTH, sized));
}

/** One fractal's canvas over the film. An iterating kernel refines: each
 * pixel's state stays on the GPU (`stateBytes`, kept only while it refines)
 * and batches of iterations advance it, each submitted once the last is
 * done and sized by its time (`nextBatch`), the canvas drawn from the state
 * after each. While a slider moves only the first `DRAG_ITERATIONS` run;
 * `SETTLE_MS` after the last move the refinement continues from them. */
export class FractalLayer {
  private readonly canvas = document.createElement('canvas');
  private readonly object: Fractal;
  private readonly sliders: readonly Slider[];
  private readonly iterations: number;
  private gpu: Gpu | null = null;
  private starting: Promise<void> | null = null;
  private failed = false;
  private last: { at: FractalDraw; moving: boolean } | null = null;
  /** The pixels' state and its bind group, for this many pixels. */
  private state: {
    bind: GPUBindGroup;
    buffers: GPUBuffer[];
    pixels: number;
  } | null = null;
  /** Counts pictures: a refinement stops once a newer one (or a hide) comes. */
  private run = 0;
  private settle: ReturnType<typeof setTimeout> | undefined;
  /** A picture asked for isn't final yet; `settled`'s waiters. */
  private busy = false;
  private readonly waiters: (() => void)[] = [];

  constructor(after: Element, object: Fractal, sliders: readonly Slider[]) {
    this.object = object;
    this.sliders = sliders;
    this.iterations = 'iterations' in object ? object.iterations : 0;
    const { style } = this.canvas;
    style.position = 'absolute';
    style.pointerEvents = 'none';
    style.display = 'none';
    after.after(this.canvas);
  }

  /** Draws `at`; `moving`: a slider moves, so an iterating kernel runs its
   * first `DRAG_ITERATIONS` and refines once it settles. */
  draw(at: FractalDraw, moving: boolean) {
    if (this.failed) return;
    this.last = { at: { ...at, numbers: at.numbers.slice() }, moving };
    this.busy = true;
    this.paint();
  }

  /** Resolves once the picture asked for last is final (or hidden). */
  settled(): Promise<void> {
    if (!this.busy) return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Starts the device and pipeline ahead of the first draw (when the film
   * opens), so a first slider move doesn't wait for them. */
  prepare() {
    if (this.failed || this.starting) return;
    this.starting = this.start().then(
      () => this.paint(),
      () => this.fail()
    );
  }

  /** Lets the film's own frame show again. */
  hide() {
    clearTimeout(this.settle);
    this.run++;
    this.last = null;
    this.free();
    this.canvas.style.display = 'none';
    this.idle();
  }

  destroy() {
    this.hide();
    this.canvas.remove();
    this.gpu?.device.destroy();
    this.gpu = null;
    this.failed = true;
  }

  /** The first batch of the picture asked for last (drawn once the device
   * is up), then its refinement: now, or `SETTLE_MS` after a slider move. */
  private paint() {
    const gpu = this.gpu;
    const last = this.last;
    if (!last) return;
    if (!gpu) {
      this.prepare();
      return;
    }
    clearTimeout(this.settle);
    const run = ++this.run;
    const [left, top, width, height] = last.at.rect;
    const [w, h] = last.at.pixels;
    const { canvas } = this;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    Object.assign(canvas.style, {
      display: 'block',
      height: `${height}px`,
      left: `${left}px`,
      top: `${top}px`,
      width: `${width}px`,
    });
    const first = Math.min(
      this.iterations,
      last.moving ? DRAG_ITERATIONS : FIRST_BATCH
    );
    const timing = this.batch(gpu, last.at, 0, first);
    const refine = () => this.refine(run, first, timing);
    if (last.moving) this.settle = setTimeout(refine, SETTLE_MS);
    else refine();
  }

  /** Advances the picture from its `first` iterations in batches, each
   * after the last is done (`timing`, its GPU time); frees the state at the
   * end. */
  private async refine(run: number, first: number, timing: Promise<number>) {
    let done = first;
    let size = first;
    let ms = await timing;
    while (run === this.run && done < this.iterations) {
      const gpu = this.gpu;
      const last = this.last;
      if (!(gpu && last)) return;
      size = Math.min(this.iterations - done, nextBatch(size, ms));
      ms = await this.batch(gpu, last.at, done, done + size);
      done += size;
    }
    if (run !== this.run) return;
    this.free();
    this.idle();
  }

  /** Submits iterations [from, to) and the canvas drawn from the state (a
   * field: its one draw); resolves to the time until its work is done. */
  private batch(gpu: Gpu, at: FractalDraw, from: number, to: number) {
    const [w, h] = at.pixels;
    const bind = this.bind(gpu, w * h);
    const data = new Float32Array(UNIFORM_BYTES / 4);
    data.set([w, h, from, to], 0);
    data.set(at.numbers.subarray(0, 4 + PARAMS), 4);
    const { device } = gpu;
    device.queue.writeBuffer(gpu.uniforms, 0, data);
    const encoder = device.createCommandEncoder();
    const status = this.state?.buffers[0];
    if (gpu.advance && status && to > from) {
      // a new picture: every pixel running from its start
      if (from === 0) encoder.clearBuffer(status);
      const pass = encoder.beginComputePass();
      pass.setPipeline(gpu.advance);
      pass.setBindGroup(0, bind);
      pass.dispatchWorkgroups(Math.ceil(w / GROUP), Math.ceil(h / GROUP));
      pass.end();
    }
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          loadOp: 'clear',
          storeOp: 'store',
          view: gpu.context.getCurrentTexture().createView(),
        },
      ],
    });
    pass.setPipeline(gpu.colour);
    pass.setBindGroup(0, bind);
    pass.draw(3);
    pass.end();
    const start = performance.now();
    device.queue.submit([encoder.finish()]);
    // A GPU error fails the layer; fail() ends the refinement (run moves on,
    // so the 0 is never used) and settles it.
    return device.queue.onSubmittedWorkDone().then(
      () => performance.now() - start,
      () => {
        this.fail();
        return 0;
      }
    );
  }

  /** The bind group over the uniforms and the state for `pixels` pixels,
   * made (and the old state freed) when that count changes. */
  private bind(gpu: Gpu, pixels: number) {
    if (this.state?.pixels === pixels) return this.state.bind;
    this.free();
    const buffers = stateBytes(this.object).map((bytes) =>
      gpu.device.createBuffer({
        size: bytes * pixels,
        usage: STORAGE | COPY_DST,
      })
    );
    const bind = gpu.device.createBindGroup({
      entries: [gpu.uniforms, ...buffers].map((buffer, binding) => ({
        binding,
        resource: { buffer },
      })),
      layout: gpu.layout,
    });
    this.state = { bind, buffers, pixels };
    return bind;
  }

  private free() {
    for (const buffer of this.state?.buffers ?? []) buffer.destroy();
    this.state = null;
  }

  private idle() {
    this.busy = false;
    for (const resolve of this.waiters.splice(0)) resolve();
  }

  private async start() {
    const adapter = await navigator.gpu?.requestAdapter();
    if (!adapter) throw new Error('no WebGPU');
    const device = await adapter.requestDevice();
    device.lost.then(() => this.fail());
    try {
      await this.build(device);
    } catch (error) {
      // a shader that doesn't compile: let go of its device too
      device.destroy();
      throw error;
    }
  }

  private async build(device: GPUDevice) {
    // the DOM types Capy builds with know WebGPU's objects, not this overload
    const context = this.canvas.getContext('webgpu') as GPUCanvasContext | null;
    if (!context) throw new Error('no WebGPU canvas');
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ alphaMode: 'opaque', device, format });
    const module = device.createShaderModule({
      code: fractalShader(this.object, this.sliders),
    });
    const storage = stateBytes(this.object).map(() => ({
      buffer: { type: 'storage' as const },
    }));
    const layout = device.createBindGroupLayout({
      entries: [{ buffer: { type: 'uniform' as const } }, ...storage].map(
        (entry, binding) => ({
          ...entry,
          binding,
          visibility: FRAGMENT | COMPUTE,
        })
      ),
    });
    const pipelineLayout = device.createPipelineLayout({
      bindGroupLayouts: [layout],
    });
    const [colour, advance] = await Promise.all([
      device.createRenderPipelineAsync({
        fragment: { entryPoint: 'fs', module, targets: [{ format }] },
        layout: pipelineLayout,
        vertex: { entryPoint: 'vs', module },
      }),
      storage.length
        ? device.createComputePipelineAsync({
            compute: { entryPoint: 'advance', module },
            layout: pipelineLayout,
          })
        : null,
    ]);
    const uniforms = device.createBuffer({
      size: UNIFORM_BYTES,
      usage: UNIFORM | COPY_DST,
    });
    if (this.failed) {
      device.destroy();
      return;
    }
    this.gpu = { advance, colour, context, device, layout, uniforms };
  }

  /** No WebGPU, or its device lost: the film's own frame stays. */
  private fail() {
    if (this.failed) return;
    this.hide();
    this.gpu = null;
    this.failed = true;
  }
}
