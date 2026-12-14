/**
 * ManimGX's player for the page: its engine (wasm-bindgen JS and WebAssembly),
 * vendored under public/vendor/manimgx (THIRD-PARTY-NOTICES.md). The film's
 * own drawing comes as take messages (take.ts); the engine draws it with
 * WebGPU, its own controls hidden (Capy draws them, FilmPlayer). It is given
 * no fonts: they only set its hidden controls' words, and a film's text comes
 * as paths.
 */

import { whenIdle } from '@/lib/whenIdle';

/** The interface rust/engine/src/web.rs exports (ManimGX browser/src/engine.ts). */
export interface Engine {
  default(options: { module_or_path: string }): Promise<unknown>;
  init(fonts: Uint8Array[]): Promise<void>;
  Player: new (
    canvas: HTMLCanvasElement,
    time: number,
    playing: boolean,
    mac: boolean
  ) => EnginePlayer;
}

/** An object the scene's author tagged with `interactive(…)`: what its
 * viewer may do to it. */
export interface FilmObject {
  /** A polyline it only moves along. */
  along?: Point[];
  /** Seconds of the frame a values object's stops stand for. */
  at?: number;
  /** Tagged objects posed with it, rigidly. */
  followers?: number[];
  /** The leader a follower moves with. */
  follows?: number;
  /** Where its viewer grabs a values object, one per stop. */
  handles?: Point[];
  id: number;
  label: string;
  move: boolean;
  /** The scene point it turns and scales about. */
  pivot?: Point;
  rotate: boolean;
  scale: boolean;
  /** Scene units it snaps to. */
  snap?: number;
  /** Degrees it turns in. */
  step?: number;
  /** Where its viewer is asked to put it, `tolerance` near. */
  target?: Point;
  tolerance?: number;
  /** The tracker's value in the film's own frame. */
  value?: number;
  /** A values object's stops: a frame drawn for each. */
  values?: number[];
  /** A rectangle [x0, y0, x1, y1] it stays inside. */
  within?: [number, number, number, number];
}

/** A point of the scene, in its units. */
export type Point = [number, number, number];

export interface EnginePlayer {
  asks(): (['scene', string] | ['fullscreen', boolean])[];
  /** Object `id`'s posed bounds in the frame shown, [x0, y0, x1, y1] in canvas
   * pixels; none when it isn't in that frame. */
  bounds(id: number): number[] | undefined;
  cancel(): void;
  readonly cursor: string;
  draw(): void;
  readonly duration: number;
  /** Shows ManimGX's own controls, or not: Capy draws its own. */
  face(show: boolean): void;
  feed(bytes: Uint8Array): void;
  free(): void;
  fullscreen(on: boolean): void;
  hide(hidden: boolean): void;
  /** While playing, stops the clock at `t` seconds, on the last frame that
   * begins before it (a slide's end shows that slide's last frame); none
   * clears it. A play from the hold, or past it, runs on. */
  holdAt(t?: number): void;
  /** Whether the frame shown is a 3D view's. */
  is3d(): boolean;
  key(key: string, ctrl: boolean, alt: boolean, meta: boolean): boolean;
  leave(): void;
  /** Colours part `part` of object `id`, drawn from a live path, by subpath:
   * `fill` and `stroke` RGBA rows, one per subpath in order (NaN: the part's
   * own; subpaths past the rows take the part's own colours), each subpath a
   * record of its own. A new `livePath` keeps the rows, new rows keep the
   * path. Empty rows: one paint again. Until `reset()`. */
  liveColors(
    id: number,
    part: number,
    fill: Float32Array,
    stroke: Float32Array
  ): void;
  /** Hides or shows part `part` of object `id` (a part the live object
   * doesn't use). */
  liveHide(id: number, part: number, hidden: boolean): void;
  /** Replaces part `part` of tagged object `id` with a mesh in scene units:
   * f32 x, y, z, normal and uv per vertex; `triangles` indexes them (empty:
   * the same triangles as last time, the vertices rewritten in place);
   * `outline`, `block` as a recorded mesh's (0: none); `rows` RGBA per vertex
   * (empty: the record's own). Keeps the record's paint, texture, light and
   * draw order. No points: draws nothing. Until `reset()` (live.ts builds
   * the arrays). */
  liveMesh(
    id: number,
    part: number,
    points: Float32Array,
    normals: Float32Array,
    uvs: Float32Array,
    triangles: Uint32Array,
    outline: number,
    block: number,
    rows: Float32Array
  ): number;
  /** Replaces part `part` of tagged object `id` with cubic Béziers in scene
   * units: `points` is x, y, z of 4 control points per cubic; `subpaths` is
   * [first, end, closed, 0] per subpath (cubic indices). Keeps the record's
   * paint and draw order. Until `reset()` (live.ts builds both arrays). */
  livePath(
    id: number,
    part: number,
    points: Float64Array,
    subpaths: Uint32Array
  ): number;
  /** Replaces part `part` of tagged object `id`, a point cloud, with points
   * in scene units: f32 x, y, z each. Keeps the record's paint, point size
   * and draw order; written in place while the count is the same. Until
   * `reset()` (live.ts builds the array). Its points. */
  livePoints(id: number, part: number, points: Float32Array): number;
  /** Restyles part `part` of object `id`: `values` fill RGBA, stroke RGBA
   * and stroke width in scene units (nine), each NaN its record's own; a
   * paint given a colour is one colour, one given an opacity alone keeps its
   * colours (a gradient too) at that opacity. Empty: its own style again.
   * The Paper theme turns these colours. Until `reset()`. */
  liveStyle(id: number, part: number, values: Float32Array): void;
  /** The tagged objects drawn in the frame shown. */
  objects(): FilmObject[];
  /** The viewer's turn of a 3D view (radians), on the scene's own camera. */
  orbit(yaw: number, pitch: number): void;
  pause(): void;
  /** The topmost tagged object at (x, y) canvas pixels. */
  pick(x: number, y: number): number | undefined;
  /** Every tagged object at (x, y) canvas pixels, topmost first. */
  pickAll(x: number, y: number): Uint32Array;
  play(): void;
  readonly playing: boolean;
  pointer(x: number, y: number): void;
  /** Holds object `id` moved by (dx, dy) canvas pixels, turned by `angle`
   * radians and scaled by `scale` about its centre, until `reset()`. */
  pose(
    id: number,
    dx: number,
    dy: number,
    angle: number,
    scale: number
  ): boolean;
  press(x: number, y: number, touch: boolean): boolean;
  /** Its clock's rate: 1 plays at the film's own speed. */
  rate: number;
  release(): boolean;
  /** Lets every pose and live path go. */
  reset(): void;
  /** Lets the viewer's turn and zoom of a 3D view go. */
  resetView(): void;
  resize(width: number, height: number, scale: number): void;
  /** Scales the current pose about its pivot, keeping any 3D turns. */
  scaleBy(id: number, factor: number): boolean;
  /** Turns a tagged 3D object as a trackball does, by a drag of (dx, dy)
   * canvas pixels since the last call. */
  spin(id: number, dx: number, dy: number): boolean;
  /** Shows a values object's stop `index` instead of the film's frame;
   * none: the film's frame. Until `reset()`. */
  stop(id: number, index?: number): boolean;
  /** Shows the film as on paper (light ground, dark ink), or as made. */
  theme(paper: boolean): void;
  time: number;
  /** Scene point → canvas pixels, through the frame shown's camera. */
  toCanvas(x: number, y: number, z?: number): Float32Array | undefined;
  /** Canvas pixels → scene point on the plane at height `z`. */
  toScene(x: number, y: number, z?: number): Float32Array | undefined;
  transparent(on: boolean): void;
  /** Turns a tagged object about the world's x, y or z axis (0, 1, 2). */
  turn(id: number, axis: 0 | 1 | 2, angle: number): boolean;
  wake(): number;
  wheel(dx: number, dy: number): boolean;
  /** The viewer's zoom of a 3D view, `factor` times closer. */
  zoom(factor: number): void;
}

export const MANIMGX_VERSION = '0.1.1-capy.10';

/** An engine of one film's own, and the call that lets it go. */
export interface FilmEngine {
  engine: Engine;
  release(): void;
}

/** An engine for one drawn film, in a frame of its own
 * (public/films/engine-frame.html). The engine keeps one GPU device and a
 * WebAssembly heap that only grows for the realm's life (a page-wide engine
 * kept 3.0 GB, 1.7 GB of it GPU, once eight films had gone, bench/manim/
 * reports/2026-11-27-note-films-memory.md); removing the frame gives them
 * back. */
export async function loadEngine(): Promise<FilmEngine> {
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = `/films/engine-frame.html?v=${MANIMGX_VERSION}`;
  const loaded = new Promise((resolve, reject) => {
    frame.addEventListener('load', resolve, { once: true });
    frame.addEventListener('error', reject, { once: true });
  });
  document.body.append(frame);
  try {
    await loaded;
    const view = frame.contentWindow as
      | (Window & { engine?: Promise<Engine> })
      | null;
    if (!view?.engine) throw new Error('the engine frame did not load');
    return { engine: await view.engine, release: () => frame.remove() };
  } catch (error) {
    frame.remove();
    throw error;
  }
}

// CMV downloads and decoding stay parallel. Let the previous note player
// finish starting its WebAssembly engine and yield before starting another.
let noteTurn = Promise.resolve();

export function loadNoteEngine(cancelled: () => boolean) {
  const start = noteTurn.then(() => (cancelled() ? undefined : loadEngine()));
  const yieldToPage = () =>
    new Promise<void>((resolve) => whenIdle(resolve, 100));
  noteTurn = start.then(yieldToPage, yieldToPage);
  return start;
}

let webGpu: Promise<boolean> | undefined;

/** Whether this browser can draw films with WebGPU: it has WebGPU and gives an
 * adapter (none while WebGPU or hardware acceleration is off, or for a
 * blocklisted GPU). A yes is kept for the page; a no is asked again next
 * time, as a restarting GPU process gives no adapter for a while. */
export function webGpuReady(): Promise<boolean> {
  webGpu ??= (async () => {
    try {
      return Boolean(await navigator.gpu?.requestAdapter());
    } catch {
      // it rejects only for options this call doesn't pass: no WebGPU here
      return false;
    }
  })().then((ready) => {
    if (!ready) webGpu = undefined;
    return ready;
  });
  return webGpu;
}
