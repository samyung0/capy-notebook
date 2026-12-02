import { describe, expect, it } from 'vitest';
import { fractalShader, wgslTree } from './fractal';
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
});
