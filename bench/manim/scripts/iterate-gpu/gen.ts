/**
 * The iterate kernel's GPU cost bench (bench/manim/reports/
 * 2026-12-03-iterate-gpu-cost.md): writes shaders.json, one shader per step
 * below over a window where z stays bounded (every pixel runs every
 * iteration), for index.html to time.
 *
 *   bun bench/manim/scripts/iterate-gpu/gen.ts > bench/manim/scripts/iterate-gpu/shaders.json
 *   python3 -m http.server -d bench/manim/scripts/iterate-gpu 8765   # open /index.html
 */
import type { Fractal, Tree } from '../../../../src/features/films/live';
import { fractalShader } from '../../../../src/features/films/fractal';

const steps: Record<string, Tree> = {
  add: ['+', ['*', 0.5, 'z'], 'c'],
  square: ['+', ['*', 'z', 'z'], 'c'],
  mulchain: ['+', ['*', 'z', 'z', 'z', 'z', 'z', 'z', 'z', 'z', 0.5], 'c'],
  pow2: ['+', ['^', 'z', 2], 'c'],
  pow15: ['+', ['^', 'z', 15], 'c'],
  pow16: ['+', ['^', 'z', 16], 'c'],
  abs: ['+', ['*', 0.5, ['abs', 'z']], 'c'],
  div: ['+', ['/', 'z', ['+', ['*', 'z', 'z'], 2]], 'c'],
  exp: ['+', ['*', 0.5, ['exp', 'z']], -0.5, 'c'],
  sin: ['+', ['*', 0.5, ['sin', 'z']], 'c'],
  cos: ['+', ['*', 0.5, ['cos', 'z']], -0.5, 'c'],
  cosh: ['+', ['*', 0.5, ['cosh', 'z']], -0.5, 'c'],
  heavy: [
    '+',
    ['*', 0.1, ['sin', 'z'], ['cos', 'w']],
    ['/', ['sinh', 'z'], ['+', ['cosh', 'z'], 3]],
    ['*', 0.1, ['exp', ['*', 0.5, 'z']]],
    ['/', ['*', 'z', 'z', 'z'], ['+', ['*', 'z', 'z'], 4]],
    ['*', 0.2, ['conj', ['sin', ['*', 'c', 'z']]]],
    ['neg', ['*', 0.3, 'z']],
    'c',
  ],
};
const common = {
  box: [0, 1, 0, 1],
  colors: [
    [0, 0, 0],
    [1, 1, 1],
  ],
  cycle: 32,
  inside: [0, 0, 0],
  iterations: 2000,
  kind: 'fractal',
  object: 0,
  window: [-0.01, 0.01, -0.01, 0.01],
} as const;
const out: Record<string, { code: string }> = {};
for (const [name, step] of Object.entries(steps)) {
  const object = {
    ...common,
    c: 'p',
    kernel: 'iterate',
    step,
    stop: { escape: 16 },
    z0: 0,
  } as unknown as Fractal;
  out[name] = { code: fractalShader(object, []) };
}
const mandelbrot = { ...common, kernel: 'mandelbrot', power: 8 } as unknown as Fractal;
out.builtin_mandelbrot_power8 = { code: fractalShader(mandelbrot, []) };
console.log(JSON.stringify(out));
