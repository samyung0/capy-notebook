import { describe, expect, it } from 'vitest';
import {
  BATCH_MS,
  fractalShader,
  nextBatch,
  stateBytes,
  wgslComplex,
  wgslTree,
} from './fractal';
import { type Fractal, liveBuilder, type Slider } from './live';

const sliders: Slider[] = [
  { digits: 2, label: 'a', max: 1, min: -1, name: 'a', value: -0.8 },
  { digits: 2, label: 'b', max: 1, min: -1, name: 'b', value: 0.16 },
];
const colors: [number, number, number][] = [
  [0, 0, 0],
  [1, 0.5, 0],
];

describe('fractals', () => {
  it("writes a field's tree as WGSL, its numbers as lets and its sliders as the shader's numbers", () => {
    const { expression, lets } = wgslTree(
      ['+', ['*', 2, ['sin', 'x']], ['^', 'b', 3], ['log', 'pi']],
      sliders
    );
    expect(expression).toBe(
      '((k0 * sin(x)) + pw(param(5u), k1) + (log(k2) * 0.4342944819032518))'
    );
    expect(lets).toBe(
      `let k0: f32 = 2.0;\n  let k1: f32 = 3.0;\n  let k2: f32 = ${Math.PI};`
    );
  });

  it('keeps a number past f32 to the largest f32, a literal WGSL takes', () => {
    expect(wgslTree(['*', 'x', -1e39], sliders).lets).toBe(
      'let k0: f32 = -3.4028234663852886e+38;'
    );
  });

  it("gives a julia's window then its c, bakes its colours into the shader, and advances its pixels' state in batches", () => {
    const julia = {
      box: [-3.2, 3.2, -1.8, 1.8],
      c: ['a', ['*', 2, 'b']],
      colors,
      cycle: 24,
      inside: [0, 0, 0.25],
      iterations: 300,
      kernel: 'julia',
      kind: 'fractal',
      object: 1,
      power: 3,
      window: [-1.6, 1.6, ['neg', 'a'], 0.9],
    } satisfies Fractal;
    const build = liveBuilder(julia, sliders);
    if (build.kind !== 'fractal') throw new Error('not a fractal');
    expect(build.fractal([-0.5, 0.25])).toEqual(
      Float32Array.of(-1.6, 1.6, 0.5, 0.9, -0.5, 0.5)
    );
    const shader = fractalShader(julia, sliders);
    expect(shader).toContain(
      'array<vec3f, 2>(vec3f(0.0, 0.0, 0.0), vec3f(1.0, 0.5, 0.0))'
    );
    expect(shader).toContain('const INSIDE = vec3f(0.0, 0.0, 0.25);');
    expect(shader).toContain('for (var k = 1; k < 3; k++)');
    expect(stateBytes(julia)).toEqual([4, 8]);
    expect(shader).toContain(`  var z = zs[px];
  if (i0 == 0) { z = p; }
  for (var i = i0; i < i1; i++) {`);
    expect(shader).toContain('{ coloured(px, nu / 24.0); return; }');
    // a pixel still running after the full count is inside
    expect(shader).toContain(`  if (i1 >= 300) { inside(px); return; }
  zs[px] = z;
}`);
  });

  const iterate = {
    box: [-4, 4, -2.25, 2.25],
    c: 'p',
    colors,
    cycle: 32,
    degree: 'b',
    inside: [0, 0, 0],
    iterations: 300,
    kernel: 'iterate',
    kind: 'fractal',
    object: 4,
    step: [
      '+',
      ['^', ['+', ['abs', ['re', 'z']], ['*', 'i', ['abs', ['im', 'z']]]], 'b'],
      'c',
      ['*', 'a', 'w'],
    ],
    stop: { escape: 16 },
    window: [-2.5, 1.5, -1.3, 0.6],
    z0: 0,
  } satisfies Fractal;

  it("writes an iterate's complex tree as vec2f calls, i and numbers as lets, a slider power as a rounded loop count", () => {
    const { expression, lets } = wgslComplex(iterate.step, sliders, 'k');
    expect(expression).toBe(
      '(cpow((cabs(cre(z)) + cmul(k0, cabs(cim(z)))), i32(round(param(5u)))) + c + cmul(vec2f(param(4u), 0.0), w))'
    );
    expect(lets).toBe('let k0 = vec2f(0.0, 1.0);');
  });

  it('tests escape before each step, counts a z that is not finite as escaped, colours by the smooth count of a slider degree, and keeps w between batches', () => {
    const build = liveBuilder(iterate, sliders);
    if (build.kind !== 'fractal') throw new Error('not a fractal');
    expect(build.fractal([-0.5, 3])).toEqual(
      Float32Array.of(-2.5, 1.5, -1.3, 0.6, -0.5, 3)
    );
    const shader = fractalShader(iterate, sliders);
    expect(shader).toContain(`    let r2 = dot(z, z);
    if (bad(r2)) { coloured(px, f32(i) / 32.0); return; }
    if (r2 > 256.0) { coloured(px, (f32(i) + 1.0 - log(0.5 * log(r2) / ${Math.log(16)}) / log(f32(i32(round(param(5u)))))) / 32.0); return; }
    let next = (cpow(`);
    expect(shader).toContain('w = z;\n    z = next;');
    expect(stateBytes(iterate)).toEqual([4, 8, 8]);
    expect(shader).toContain(`  var z = zs[px];
  var w = ws[px];
  if (i0 == 0) { z = a0; w = vec2f(0.0); }`);
    expect(shader).toContain('  ws[px] = w;');
  });

  it('stops a converging iterate on a small step, coloured by its count, and leaves a z that is not finite inside', () => {
    const nova = {
      ...iterate,
      degree: undefined,
      step: [
        '+',
        ['-', 'z', ['/', ['-', ['^', 'z', 3], 1], ['*', 3, ['^', 'z', 2]]]],
        'c',
      ],
      stop: { color: 'count', converge: 1e-6 },
      z0: 1,
    } satisfies Fractal;
    const shader = fractalShader(nova, sliders);
    expect(shader).toContain('if (i0 == 0) { z = a0; }');
    expect(shader).toContain(
      'if (bad(d) || bad(dot(z, z))) { inside(px); return; }\n    if (d < 0.000001) { coloured(px, f32(i) / 32.0); return; }'
    );
    // its step doesn't read w: none kept
    expect(stateBytes(nova)).toEqual([4, 8]);
    expect(shader).not.toContain('ws');
  });

  it("draws a field's pixels in one pass, with no state", () => {
    const field = {
      box: [-4, 4, -2.25, 2.25],
      colors,
      f: ['sin', 'x'],
      inside: [0, 0, 0],
      kernel: 'field',
      kind: 'fractal',
      object: 3,
      range: [-1, 1],
      window: [-4, 4, -2.25, 2.25],
    } satisfies Fractal;
    expect(stateBytes(field)).toEqual([]);
    const shader = fractalShader(field, sliders);
    expect(shader).toContain('return vec4f(kernel(point(at.xy)), 1.0);');
    expect(shader).not.toContain('@compute');
  });

  it('sizes each batch to the target GPU time from the last, growing at most fourfold', () => {
    expect(nextBatch(100, BATCH_MS / 2)).toBe(200);
    expect(nextBatch(400, BATCH_MS * 2)).toBe(200);
    expect(nextBatch(10, 1)).toBe(40);
    expect(nextBatch(1, 10_000)).toBe(1);
  });
});
