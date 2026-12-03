import { describe, expect, it } from 'vitest';
import { fractalShader, wgslComplex, wgslTree } from './fractal';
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

  it("gives a julia's window then its c, and bakes its colours into the shader", () => {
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

  it('tests escape before each step, counts a z that is not finite as escaped, and colours by the smooth count of a slider degree', () => {
    const build = liveBuilder(iterate, sliders);
    if (build.kind !== 'fractal') throw new Error('not a fractal');
    expect(build.fractal([-0.5, 3])).toEqual(
      Float32Array.of(-2.5, 1.5, -1.3, 0.6, -0.5, 3)
    );
    const shader = fractalShader(iterate, sliders);
    expect(shader).toContain(`    let r2 = dot(z, z);
    if (bad(r2)) { return cyclic(f32(i) / 32.0); }
    if (r2 > 256.0) { return cyclic((f32(i) + 1.0 - log(0.5 * log(r2) / ${Math.log(16)}) / log(f32(i32(round(param(5u)))))) / 32.0); }
    let next = (cpow(`);
    expect(shader).toContain('w = z;\n    z = next;');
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
    expect(shader).toContain('var z = a0;');
    expect(shader).toContain(
      'if (bad(d) || bad(dot(z, z))) { return INSIDE; }\n    if (d < 0.000001) { return cyclic(f32(i) / 32.0); }'
    );
  });
});
