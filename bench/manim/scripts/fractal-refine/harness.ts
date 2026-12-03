/**
 * The fractal refinement bench's page (run.mjs drives it, probe.js records
 * the GPU work): one film fractal in Capy's own `FractalLayer` at a chosen
 * pixel size, dragged for some frames and then let go, so the single-pass
 * settle draw and the batched one are measured alike. Served by the app's dev
 * server at /bench/manim/scripts/fractal-refine/index.html.
 */
import { readFilm } from '@/features/films/cmv';
import { type FractalDraw, FractalLayer } from '@/features/films/fractal';
import { type Fractal, liveBuilder, type Tree } from '@/features/films/live';

/** The iterate cost bench's heaviest step (39 nodes), reading w. */
const HEAVY: Tree = [
  '+',
  ['*', 0.1, ['sin', 'z'], ['cos', 'w']],
  ['/', ['sinh', 'z'], ['+', ['cosh', 'z'], 3]],
  ['*', 0.1, ['exp', ['*', 0.5, 'z']]],
  ['/', ['*', 'z', 'z', 'z'], ['+', ['*', 'z', 'z'], 4]],
  ['*', 0.2, ['conj', ['sin', ['*', 'c', 'z']]]],
  ['neg', ['*', 0.3, 'z']],
  'c',
];

interface Run {
  /** Frames of drag draws before the last move. */
  drag: number;
  film: string;
  /** The heavy step near the GPU cap (1,000 iterations, z bounded so every
   * pixel runs every iteration) in place of the fractal's own. */
  heavy?: boolean;
  /** Copies each submit's picture (probe.js `grab`) for `image`. */
  grab?: boolean;
  /** The fractal's index among the film's fractals. */
  index: number;
  pixels: [number, number];
  /** The last draw a still one (as after a resize): refined from its first
   * batch, not from a drag draw. */
  still?: boolean;
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let layer: FractalLayer | null = null;

async function run({ drag, film, grab, heavy, index, pixels, still }: Run) {
  layer?.destroy();
  const bytes = new Uint8Array(await (await fetch(film)).arrayBuffer());
  const { meta } = readFilm(bytes);
  const sliders = meta.sliders ?? [];
  const live = meta.live ?? [];
  const fractals = live.filter((o): o is Fractal => o.kind === 'fractal');
  let object = fractals[index];
  if (!object) throw new Error(`no fractal ${index}`);
  if (heavy)
    object = {
      ...object,
      c: 'p',
      degree: undefined,
      iterations: 1000,
      kernel: 'iterate',
      step: HEAVY,
      stop: { escape: 16 },
      window: [-0.01, 0.01, -0.01, 0.01],
      z0: 0,
    } as Fractal;
  const build = liveBuilder(object, sliders, live);
  if (build.kind !== 'fractal') throw new Error('not a fractal');
  const anchor = document.getElementById('anchor');
  if (!anchor) throw new Error('no anchor');
  layer = new FractalLayer(anchor, object, sliders);
  probe().grab = grab ? anchor.nextElementSibling : null;
  layer.prepare();
  await wait(2500);
  const own = sliders.map((s) => s.value);
  const at = (values: number[]): FractalDraw => {
    const numbers = build.fractal(values);
    if (!numbers) throw new Error('no numbers');
    return { numbers, pixels, rect: [0, 0, pixels[0], pixels[1]] };
  };
  const first = sliders[0];
  for (let k = 0; k < drag; k++) {
    const values = [...own];
    if (first && !heavy)
      values[0] =
        first.value +
        0.1 * (first.max - first.min) * Math.sin(k / 5);
    layer.draw(at(values), true);
    await frame();
  }
  const t0 = performance.now();
  layer.draw(at(own), !still);
  return { t0 };
}

/** probe.js's record. */
const probe = () =>
  (window as unknown as { __gpu: { copy?: HTMLCanvasElement; grab: Element | null } })
    .__gpu;

/** The layer's last picture (a run with `grab`), as a PNG data URL. */
function image() {
  const copy = probe().copy;
  if (!copy) throw new Error('no picture grabbed');
  return copy.toDataURL('image/png');
}

/** The share of pixels whose RGB differs from `other`'s (a PNG data URL),
 * and the largest difference in any channel. */
async function compare(other: string) {
  const load = async (url: string) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.width;
    c.height = img.height;
    const g = c.getContext('2d');
    if (!g) throw new Error('no 2d');
    g.drawImage(img, 0, 0);
    return g.getImageData(0, 0, img.width, img.height).data;
  };
  const [a, b] = await Promise.all([load(image()), load(other)]);
  if (a.length !== b.length) return { differing: 1, largest: 255 };
  let differing = 0;
  let largest = 0;
  for (let i = 0; i < a.length; i += 4) {
    let d = 0;
    for (let k = 0; k < 3; k++)
      d = Math.max(d, Math.abs((a[i + k] ?? 0) - (b[i + k] ?? 0)));
    if (d) differing++;
    largest = Math.max(largest, d);
  }
  return { differing: differing / (a.length / 4), largest };
}

Object.assign(window, { bench: { compare, image, run } });
