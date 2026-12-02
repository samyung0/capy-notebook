/**
 * Fractals (the live format's addendum 4): Capy generates a preset kernel's
 * WGSL (authors never ship shaders) and draws it on a WebGPU canvas laid over
 * the film's box. The film's own frame shows under it until a slider moves,
 * and again where WebGPU is missing or its device is lost.
 */

import type { Fractal, Slider, Tree } from './live';

/** An iterating kernel's iterations while a slider moves, and how long after
 * the last move its full count is drawn (pending Epo's sign-off). */
export const DRAG_ITERATIONS = 100;
export const SETTLE_MS = 150;

/** The shader's numbers: the window, then the kernel's (live.ts
 * `fractalBuilder`): a julia's c, a newton's 3–9 coefficient pairs, a
 * field's 8 sliders at most. */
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
  // not finite (all exponent bits set): read from the bits, which no
  // compiler may assume away as it may a NaN comparison
  if ((bitcast<u32>(v) & 0x7f800000u) == 0x7f800000u) { return INSIDE; }
  return linear((v - ${literal(lo)}) / ${literal(hi - lo)});`;
    }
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
      if (!this.starting)
        this.starting = this.start().then(
          () => this.render(this.waiting),
          () => this.fail()
        );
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
