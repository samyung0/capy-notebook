/**
 * Fractals (the live format's addendums 4 and 5): Capy generates a preset
 * kernel's WGSL, or an iterate kernel's from the film's complex trees
 * (authors never ship shaders), and draws it on a WebGPU canvas laid over the
 * film's box. The film's own frame shows under it until a slider moves, and
 * again where WebGPU is missing or its device is lost.
 */

import type { Fractal, Slider, Tree } from './live';

/** An iterating kernel's iterations while a slider moves, and how long after
 * the last move its full count is drawn (pending Epo's sign-off). */
export const DRAG_ITERATIONS = 100;
export const SETTLE_MS = 150;

/** The shader's numbers: the window, then the kernel's (live.ts
 * `fractalBuilder`): a julia's c, a newton's 3–9 coefficient pairs, a
 * field's or an iterate's 8 sliders at most. */
const PARAMS = 20;
const UNIFORM_BYTES = 32 + 4 * PARAMS;
/** GPUBufferUsage's UNIFORM and COPY_DST (the DOM types lack its values). */
const UNIFORM = 0x40;
const COPY_DST = 0x08;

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

/** An iterate kernel's body (addendum 5): z = z0(p), c = c(p), w = 0, then
 * w ← z and z ← step until it escapes (tested first, a z that isn't finite
 * counting as escaped) or converges (a z that isn't finite is inside). */
function iterateBody(
  object: Extract<Fractal, { kernel: 'iterate' }>,
  sliders: readonly Slider[]
) {
  const z0 = wgslComplex(object.z0, sliders, 'a');
  const c = wgslComplex(object.c, sliders, 'b');
  const step = wgslComplex(object.step, sliders, 'k');
  const { degree, stop } = object;
  const cycle = literal(object.cycle);
  const head = `
  ${z0.lets}
  ${c.lets}
  ${step.lets}
  var z = ${z0.expression};
  let c = ${c.expression};
  var w = vec2f(0.0);
  let n = i32(u.size.z);`;
  if ('escape' in stop) {
    const r = stop.escape;
    const count =
      degree === undefined
        ? 'f32(i)'
        : `f32(i) + 1.0 - log(0.5 * log(r2) / ${literal(Math.log(r))}) / log(f32(${wgslWhole(degree, sliders)}))`;
    return `${head}
  for (var i = 0; i < n; i++) {
    let r2 = dot(z, z);
    if (bad(r2)) { return cyclic(f32(i) / ${cycle}); }
    if (r2 > ${literal(r * r)}) { return cyclic((${count}) / ${cycle}); }
    let next = ${step.expression};
    w = z;
    z = next;
  }
  return INSIDE;`;
  }
  const color =
    stop.color === 'angle'
      ? 'atan2(z.y, z.x) / 6.283185307179586'
      : `f32(i) / ${cycle}`;
  return `${head}
  for (var i = 0; i < n; i++) {
    let next = ${step.expression};
    let s = next - z;
    w = z;
    z = next;
    let d = dot(s, s);
    if (bad(d) || bad(dot(z, z))) { return INSIDE; }
    if (d < ${literal(stop.converge)}) { return cyclic(${color}); }
  }
  return INSIDE;`;
}

const vec3 = ([r, g, b]: readonly number[]) =>
  `vec3f(${literal(r ?? 0)}, ${literal(g ?? 0)}, ${literal(b ?? 0)})`;

/** The kernel's body: p, the pixel's point in the plane, to its colour. */
function kernelBody(object: Fractal, sliders: readonly Slider[]) {
  switch (object.kernel) {
    case 'mandelbrot':
    case 'julia': {
      const julia = object.kernel === 'julia';
      return `
  var z = ${julia ? 'p' : 'vec2f(0.0)'};
  let c = ${julia ? 'vec2f(param(4u), param(5u))' : 'p'};
  let n = i32(u.size.z);
  for (var i = 0; i < n; i++) {
    let r2 = dot(z, z);
    if (r2 > 256.0) {
      let nu = f32(i) + 1.0 - log(0.5 * log(r2) / log(16.0)) / log(${literal(object.power)});
      return cyclic(nu / ${literal(object.cycle)});
    }
    var w = z;
    for (var k = 1; k < ${object.power}; k++) { w = cmul(w, z); }
    z = w + c;
  }
  return INSIDE;`;
    }
    case 'newton': {
      const n = object.coefficients.length;
      return `
  var z = p;
  let n = i32(u.size.z);
  for (var i = 0; i < n; i++) {
    var q = vec2f(param(4u), param(5u));
    var dq = vec2f(0.0);
    for (var k = 1u; k < ${n}u; k++) {
      dq = cmul(dq, z) + q;
      q = cmul(q, z) + vec2f(param(4u + 2u * k), param(5u + 2u * k));
    }
    let d = dot(dq, dq);
    if (d == 0.0) { return INSIDE; }
    let s = vec2f(q.x * dq.x + q.y * dq.y, q.y * dq.x - q.x * dq.y) / d;
    z = z - s;
    if (dot(s, s) < 1e-10) { return cyclic(atan2(z.y, z.x) / 6.283185307179586); }
  }
  return INSIDE;`;
    }
    case 'field': {
      const { expression, lets } = wgslTree(object.f, sliders);
      const [lo, hi] = object.range;
      return `
  let x = p.x;
  let y = p.y;
  ${lets}
  let v = ${expression};
  if (bad(v)) { return INSIDE; }
  return linear((v - ${literal(lo)}) / ${literal(hi - lo)});`;
    }
    case 'iterate':
      return iterateBody(object, sliders);
  }
}

/** The whole shader: a triangle over the canvas; each pixel's point in the
 * plane (its middle, the top row the window's top edge) through the kernel. */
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
fn kernel(p: vec2f) -> vec3f {${kernelBody(object, sliders)}
}

@vertex fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let corner = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(corner[i], 0.0, 1.0);
}

@fragment fn fs(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let w = u.window;
  let p = vec2f(w.x + at.x * (w.y - w.x) / u.size.x, w.w - at.y * (w.w - w.z) / u.size.y);
  return vec4f(kernel(p), 1.0);
}
`;
}

interface Gpu {
  bind: GPUBindGroup;
  context: GPUCanvasContext;
  device: GPUDevice;
  pipeline: GPURenderPipeline;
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

/** One fractal's canvas over the film: drawn at `DRAG_ITERATIONS` while
 * draws come quickly, at its full count `SETTLE_MS` after the last. */
export class FractalLayer {
  private readonly canvas = document.createElement('canvas');
  private readonly object: Fractal;
  private readonly sliders: readonly Slider[];
  private gpu: Gpu | null = null;
  private starting: Promise<void> | null = null;
  private waiting = 0;
  private failed = false;
  private last: FractalDraw | null = null;
  private settle: ReturnType<typeof setTimeout> | undefined;

  constructor(after: Element, object: Fractal, sliders: readonly Slider[]) {
    this.object = object;
    this.sliders = sliders;
    const { style } = this.canvas;
    style.position = 'absolute';
    style.pointerEvents = 'none';
    style.display = 'none';
    after.after(this.canvas);
  }

  /** Draws `at`; `moving`: a slider moves, so an iterating kernel takes
   * fewer iterations until it settles. */
  draw(at: FractalDraw, moving: boolean) {
    if (this.failed) return;
    this.last = { ...at, numbers: at.numbers.slice() };
    clearTimeout(this.settle);
    const iterations = 'iterations' in this.object ? this.object.iterations : 0;
    const fast = moving && iterations > DRAG_ITERATIONS;
    this.render(fast ? DRAG_ITERATIONS : iterations);
    if (fast)
      this.settle = setTimeout(() => this.render(iterations), SETTLE_MS);
  }

  /** Starts the device and pipeline ahead of the first draw (when the film
   * opens), so a first slider move doesn't wait for them. */
  prepare() {
    if (this.failed || this.starting) return;
    this.starting = this.start().then(
      () => this.render(this.waiting),
      () => this.fail()
    );
  }

  /** Lets the film's own frame show again. */
  hide() {
    clearTimeout(this.settle);
    this.last = null;
    this.canvas.style.display = 'none';
  }

  destroy() {
    this.hide();
    this.canvas.remove();
    this.gpu?.device.destroy();
    this.gpu = null;
    this.failed = true;
  }

  private render(iterations: number) {
    const at = this.last;
    if (!at) return;
    const gpu = this.gpu;
    if (!gpu) {
      // drawn once the device is up, at the count asked for last
      this.waiting = iterations;
      this.prepare();
      return;
    }
    const [left, top, width, height] = at.rect;
    const [w, h] = at.pixels;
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
    const data = new Float32Array(UNIFORM_BYTES / 4);
    data.set([w, h, iterations, 0], 0);
    data.set(at.numbers.subarray(0, 4 + PARAMS), 4);
    gpu.device.queue.writeBuffer(gpu.uniforms, 0, data);
    const encoder = gpu.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          loadOp: 'clear',
          storeOp: 'store',
          view: gpu.context.getCurrentTexture().createView(),
        },
      ],
    });
    pass.setPipeline(gpu.pipeline);
    pass.setBindGroup(0, gpu.bind);
    pass.draw(3);
    pass.end();
    gpu.device.queue.submit([encoder.finish()]);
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
    const pipeline = await device.createRenderPipelineAsync({
      fragment: { entryPoint: 'fs', module, targets: [{ format }] },
      layout: 'auto',
      vertex: { entryPoint: 'vs', module },
    });
    const uniforms = device.createBuffer({
      size: UNIFORM_BYTES,
      usage: UNIFORM | COPY_DST,
    });
    const bind = device.createBindGroup({
      entries: [{ binding: 0, resource: { buffer: uniforms } }],
      layout: pipeline.getBindGroupLayout(0),
    });
    if (this.failed) {
      device.destroy();
      return;
    }
    this.gpu = { bind, context, device, pipeline, uniforms };
  }

  /** No WebGPU, or its device lost: the film's own frame stays. */
  private fail() {
    if (this.failed) return;
    this.hide();
    this.gpu = null;
    this.failed = true;
  }
}
