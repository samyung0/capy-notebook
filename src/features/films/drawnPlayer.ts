/**
 * A drawn film on a canvas: ManimGX's player with its own face hidden (Capy
 * draws the controls, FilmPlayer), drawn when it is due and fed the film's
 * take as the worker writes it. Its viewer grabs what the scene's author
 * tagged (`interactive(…)` in the exporter): a drag moves an object,
 * Shift-drag or an object that only turns turns it, the wheel scales it; on a
 * 3D view a drag on empty film orbits the camera, the wheel zooms and a
 * tagged object spins. Grabbing pauses the film; playing or seeking lets
 * every pose go. The wiring follows ManimGX's <manimgx-player> element
 * (browser/src/player.ts, MIT).
 */
import type { FilmControl } from './control';
import type { Engine, EnginePlayer, FilmObject } from './engine';
import { FractalLayer } from './fractal';
import {
  type Fractal,
  type LiveBuild,
  type LiveElements,
  type LiveMesh,
  type LiveObject,
  liveBuilder,
  liveReads,
  type Slider,
  type StyleBuild,
  styleBuilder,
  styleReads,
} from './live';

const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

/** How long a film sits paused and untouched before it rests: its player and
 * engine go (several hundred MB on a 3D film, bench/manim/reports/
 * 2026-11-27-manimgx-memory.md), its last picture stays. */
const REST_MS = 60_000;
/** A press that moves less than this (CSS pixels) is a click. */
const CLICK_SLOP = 4;
/** Radians a 3D view turns per CSS pixel dragged. */
const ORBIT = 0.006;
/** How near (CSS pixels) a press takes a values object's handle. */
const HANDLE = 24;
/** A flicked 3D object keeps this much of its spin each frame. */
const FRICTION = 0.94;
/** Arrow keys as steps across and down. */
const ARROWS: Record<string, [number, number]> = {
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
};

interface Pose {
  angle: number;
  dx: number;
  dy: number;
  scale: number;
}
const STILL: Pose = { angle: 0, dx: 0, dy: 0, scale: 1 };

type Drag =
  | { kind: 'click'; x: number; y: number }
  | {
      from: [number, number];
      kind: 'orbit';
      /** Playing when pressed: a still release then leaves it paused. */
      playing: boolean;
      x: number;
      y: number;
    }
  | { id: number; kind: 'spin'; x: number; y: number }
  | { id: number; kind: 'stops'; x: number; y: number }
  | {
      /** The object pinched (its pose then), or the 3D view (its zoom). */
      from: Pose | number;
      id?: number;
      kind: 'pinch';
      /** The two fingers' distance, angle and midpoint when they met. */
      span: number;
      tilt: number;
      mid: [number, number];
      x: number;
      y: number;
    }
  | {
      /** Its centre (or pivot) when taken, canvas pixels. */
      centre: [number, number];
      from: Pose;
      id: number;
      kind: 'pose';
      turn: boolean;
      x: number;
      y: number;
    };

type Xy = ArrayLike<number>;
const near = (a: Xy, b: Xy) =>
  Math.hypot((a[0] ?? 0) - (b[0] ?? 0), (a[1] ?? 0) - (b[1] ?? 0));

/** The point of polyline `line` nearest `p` (2D, in the scene's plane). */
function onLine(line: readonly (readonly number[])[], p: Xy) {
  let best: [number, number] = [p[0] ?? 0, p[1] ?? 0];
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = 1; i < line.length; i++) {
    const [ax = 0, ay = 0] = line[i - 1] ?? [];
    const [bx = 0, by = 0] = line[i] ?? [];
    const px = p[0] ?? 0;
    const py = p[1] ?? 0;
    const len = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = len
      ? Math.max(
          0,
          Math.min(1, ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / len)
        )
      : 0;
    const q: [number, number] = [ax + t * (bx - ax), ay + t * (by - ay)];
    const d = near(q, p);
    if (d < bestD) [best, bestD] = [q, d];
  }
  return best;
}

const NO_FLOATS = new Float32Array(0);
const NO_INDEXES = new Uint32Array(0);

/** Whether its viewer may hold a tagged object (move, turn, scale it or step
 * its values), not only see it drawn again from a slider. */
const holdable = (o: FilmObject) =>
  o.move || o.rotate || o.scale || o.handles !== undefined;

/** A tagged object in the frame shown, with its box in CSS pixels. */
export interface ShownObject extends FilmObject {
  box: [number, number, number, number];
}

export class DrawnPlayer implements FilmControl {
  private readonly player: EnginePlayer;
  private readonly controller = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private frame = 0;
  private failed = false;
  private active = performance.now();
  private readonly rest: ReturnType<typeof setInterval>;

  private readonly box: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly onChange: () => void;
  private readonly onError: (error: unknown) => void;
  private readonly onRest: () => void;
  private readonly onToggle: () => void;
  private readonly poses = new Map<number, Pose>();
  private view: [number, number, number] = [0, 0, 1]; // yaw, pitch, zoom
  private drag: Drag | null = null;
  private hover: number | undefined;
  /** The stop each values object shows, by id. */
  private readonly stops = new Map<number, number>();
  private flick = 0;
  private paper = false;
  /** Grabbed or turned since the film last played or was sought. */
  touched = false;
  /** Goes up whenever anything is posed, stepped, turned or let go: a Check
   * holds for the version it was made at. */
  version = 0;
  /** The values its viewer may set, and the objects drawn again from them. */
  sliders: readonly Slider[] = [];
  private live: {
    build: LiveBuild;
    object: LiveObject;
    /** The sliders its drawing reads, by index. */
    reads: Set<number>;
    style: StyleBuild | null;
    /** The sliders its style reads, by index. */
    styleReads: Set<number>;
  }[] = [];
  /** The sliders' values the viewer set; none: the film's own. */
  private values: number[] | null = null;
  /** Sliders moved since the live objects were last drawn, drawn on the next
   * frame (input events come faster than frames). */
  private readonly moving = new Set<number>();
  private liveFrame = 0;
  /** Live objects drawn again since the film last let go (their `hide`
   * parts hidden), with the triangles a surface last sent the engine, or a
   * path's elements its style's rows are made from. */
  private readonly redrawn = new Map<
    LiveObject,
    Uint32Array | LiveElements | null
  >();
  /** The canvas changed size since the engine last drew. */
  private resized = false;
  /** Each live fractal: its canvas over the film (its pipeline started when
   * the film's live objects arrive), and the numbers it was drawn from since
   * the film last let go (drawn again when the canvas resizes). */
  private readonly fractals = new Map<
    Fractal,
    { layer: FractalLayer; numbers: Float32Array | null }
  >();
  /** The tagged object the keyboard holds (Tab picks it). */
  selected: number | undefined;
  private touchAction = '';
  /** Where its viewer asked to be, in a second that has not arrived yet
   * (the film plays as it downloads), and whether to play on from there:
   * the picture stays as it is until that second is in. */
  private wanted: { play: boolean; time: number; until?: number } | undefined;
  /** The whole film has arrived. */
  private whole = false;
  private onDrawn: (() => void) | undefined;
  /** The film's own width: the canvas never draws more pixels than it was
   * exported at (a Retina or full-screen canvas would cost several times the
   * GPU memory and look no sharper than the export,
   * bench/manim/reports/2026-11-27-manimgx-memory.md). */
  private readonly filmWidth: number;

  constructor(
    engine: Engine,
    box: HTMLElement,
    canvas: HTMLCanvasElement,
    filmWidth: number,
    time: number,
    {
      onChange,
      onDrawn,
      onError,
      onRest,
      onToggle,
    }: {
      /** What FilmPlayer shows changed: a pose, the hover, grabbing. */
      onChange: () => void;
      /** Its first picture is up. */
      onDrawn: () => void;
      onError: (error: unknown) => void;
      /** It has sat paused and untouched for REST_MS. */
      onRest: () => void;
      /** A click on the film, not on a tagged object: play or pause. */
      onToggle: () => void;
    }
  ) {
    this.box = box;
    this.canvas = canvas;
    this.filmWidth = filmWidth;
    this.onChange = onChange;
    this.onDrawn = onDrawn;
    this.onError = onError;
    this.onRest = onRest;
    this.onToggle = onToggle;
    const rect = canvas.getBoundingClientRect();
    this.player = new engine.Player(canvas, time, false, MAC);
    this.player.face(false);
    this.size(
      rect.width,
      rect.width * devicePixelRatio,
      rect.height * devicePixelRatio
    );
    this.wire();
    this.rest = setInterval(() => {
      // what the viewer arranged stays: a moved film never rests
      if (this.playing || this.moved) this.active = performance.now();
      else if (performance.now() - this.active > REST_MS) this.onRest();
    }, 5000);
  }

  /** Sizes the canvas from its CSS width and its size in screen pixels,
   * capped at the film's own width. */
  private size(cssWidth: number, width: number, height: number) {
    const cap = Math.min(1, this.filmWidth / width);
    const w = Math.max(1, Math.round(width * cap));
    const h = Math.max(1, Math.round(height * cap));
    this.canvas.width = w;
    this.canvas.height = h;
    this.player.resize(w, h, w / Math.max(1, cssWidth));
  }

  /** Takes the film's next second, `last` with its final one. */
  feed(bytes: Uint8Array, last: boolean) {
    if (this.failed) return;
    try {
      this.player.feed(bytes);
      if (last) this.whole = true;
      const wanted = this.wanted;
      if (wanted && (this.whole || this.player.duration >= wanted.time)) {
        this.wanted = undefined;
        this.player.time = wanted.time;
        if (wanted.play) {
          this.player.holdAt(wanted.until);
          this.player.play();
        }
      }
    } catch (error) {
      this.fail(error);
      return;
    }
    this.after();
  }

  /** Whether it shows as on paper: a light ground, dark ink. */
  get theme() {
    return this.paper;
  }

  set theme(paper: boolean) {
    this.active = performance.now();
    this.paper = paper;
    this.player.theme(paper);
    this.after();
  }

  set transparent(on: boolean) {
    this.player.transparent(on);
    this.after();
  }

  get duration() {
    return this.player.duration;
  }

  /** Playing, or about to once the second asked for arrives. */
  get playing() {
    return this.wanted?.play ?? this.player.playing;
  }

  get rate() {
    return this.player.rate;
  }

  set rate(rate: number) {
    this.player.rate = rate;
    this.after();
  }

  get time() {
    return this.wanted?.time ?? this.player.time;
  }

  /** Seeks; the viewer's poses go. A time that has not arrived yet is kept
   * (`wanted`) and gone to when it has. */
  set time(t: number) {
    this.active = performance.now();
    this.letGo();
    if (this.whole || t <= this.player.duration) {
      this.wanted = undefined;
      this.player.time = t;
    } else {
      this.wanted = { play: false, time: t };
      this.player.pause();
    }
    this.after();
  }

  /** Plays on, up to `until` if given; the viewer's poses go. */
  play(until?: number) {
    if (this.failed) return;
    this.letGo();
    this.selected = undefined;
    if (this.wanted) {
      this.wanted.play = true;
      this.wanted.until = until;
    } else {
      this.player.holdAt(until);
      this.player.play();
    }
    this.active = performance.now();
    this.after();
  }

  pause() {
    if (this.failed) return;
    if (this.wanted) this.wanted.play = false;
    this.player.pause();
    this.after();
  }

  /** Whether the frame shown looks at its scene in 3D: a 3D view whose
   * camera is tilted, so the scene's up shows on the canvas. A 3D scene seen
   * straight from above (a slide of flat shapes) is held as a 2D film's. */
  get is3d() {
    if (!this.player.is3d()) return false;
    const a = this.player.toCanvas(0, 0, 0);
    const b = this.player.toCanvas(0, 0, 1);
    return !(a && b) || near(a, b) > 0.5;
  }

  /** Whether the viewer has moved anything, turned the view or set a slider. */
  get moved() {
    return (
      this.values !== null ||
      this.poses.size > 0 ||
      this.stops.size > 0 ||
      this.view.some((v, i) => v !== (i === 2 ? 1 : 0)) ||
      this.spun
    );
  }
  private spun = false;

  get grabbing() {
    return this.drag !== null && this.drag.kind !== 'click';
  }

  /** The tagged objects in the frame shown, boxed in CSS pixels. */
  shown(): ShownObject[] {
    const k = this.canvas.clientWidth / Math.max(1, this.canvas.width);
    return this.player.objects().flatMap((object) => {
      if (object.handles) {
        const h = this.handle(object);
        if (!h) return [];
        const r = HANDLE / 2;
        return [
          {
            ...object,
            box: [h[0] * k - r, h[1] * k - r, h[0] * k + r, h[1] * k + r],
          },
        ];
      }
      // its leader is the one held; a live object is only drawn again
      if (object.follows !== undefined || !holdable(object)) return [];
      const b = this.player.bounds(object.id);
      return b
        ? [
            {
              ...object,
              box: [
                b[0] * k,
                b[1] * k,
                b[2] * k,
                b[3] * k,
              ] as ShownObject['box'],
            },
          ]
        : [];
    });
  }

  /** The film's sliders and its live objects (cmv.ts checked them). */
  setLive(sliders: readonly Slider[], live: readonly LiveObject[]) {
    this.sliders = sliders;
    for (const { layer } of this.fractals.values()) layer.destroy();
    this.fractals.clear();
    // each fractal's pipeline starts now, not on the first slider move
    for (const object of live)
      if (object.kind === 'fractal') {
        const layer = new FractalLayer(this.canvas, object, sliders);
        layer.prepare();
        this.fractals.set(object, { layer, numbers: null });
      }
    const indexes = (names: Set<string>) =>
      new Set(sliders.flatMap((s, k) => (names.has(s.name) ? [k] : [])));
    this.live = live.map((object) => ({
      build: liveBuilder(object, sliders, live),
      object,
      reads: indexes(liveReads(object, live)),
      style: object.style
        ? styleBuilder(object.style, object.kind, sliders)
        : null,
      styleReads: indexes(
        object.style ? styleReads(object.style) : new Set<string>()
      ),
    }));
  }

  /** Resolves once every fractal's picture asked for is final (refined to
   * its full count, or hidden). */
  async settled() {
    await Promise.all(
      [...this.fractals.values()].map(({ layer }) => layer.settled())
    );
  }

  /** The sliders' values shown: the viewer's, or the film's own. */
  get sliderValues(): readonly number[] {
    return this.values ?? this.sliders.map((s) => s.value);
  }

  /** Sets slider `index` to `value`: the film pauses and, on the next frame,
   * every live object reading a moved slider is drawn again for the sliders'
   * values (a point moved by a pose, any other object's part replaced by its
   * new path, its `hide` parts hidden). */
  slide(index: number, value: number) {
    if (this.failed) return;
    const values = [...this.sliderValues];
    values[index] = value;
    this.hold();
    this.values = values;
    this.moving.add(index);
    this.liveFrame ||= requestAnimationFrame(() => this.redraw());
    this.onChange();
  }

  private redraw() {
    this.liveFrame = 0;
    const values = this.values;
    if (this.failed || !values) return;
    const own = this.sliders.map((s) => s.value);
    const moved = (reads: Set<number>) =>
      [...reads].some((k) => this.moving.has(k));
    for (const { build, object, reads, style, styleReads } of this.live) {
      const drawing = moved(reads);
      const styling = style !== null && (drawing || moved(styleReads));
      if (styling) this.restyle(object, build, style, values, drawing);
      if (!drawing) continue;
      if (build.kind === 'style') continue;
      if (build.kind === 'point') {
        const at = build.at(values);
        const from = build.at(own);
        const a = at && this.player.toCanvas(at[0], at[1], 0);
        const b = from && this.player.toCanvas(from[0], from[1], 0);
        if (!(a && b)) continue;
        this.setPose(object.object, {
          ...STILL,
          dx: (a[0] ?? 0) - (b[0] ?? 0),
          dy: (a[1] ?? 0) - (b[1] ?? 0),
        });
        continue;
      }
      if (build.kind === 'mesh')
        this.drawn(object, this.liveMesh(object, build.mesh(values)));
      else if (build.kind === 'cloud') {
        const cloud = build.cloud(values);
        if (!cloud) continue;
        this.player.livePoints(object.object, object.part ?? 0, cloud);
        this.drawn(object, null);
      } else if (build.kind === 'fractal') {
        const numbers = build.fractal(values);
        if (numbers && object.kind === 'fractal')
          this.drawFractal(object, numbers, true);
      } else this.livePath(object, build, values, style);
    }
    this.moving.clear();
    this.after();
    this.onChange();
  }

  /** Draws a fractal on its canvas over the box's place on the film (its
   * corners through `toCanvas`), in the film canvas's pixels; not on a 3D
   * view or a frame without its object, where the film's own shows. */
  private drawFractal(object: Fractal, numbers: Float32Array, moving: boolean) {
    const fractal = this.fractals.get(object);
    if (!fractal) throw new Error('a fractal drawn that setLive did not take');
    fractal.numbers = numbers;
    const [x0, x1, y0, y1] = object.box;
    const shown = !this.player.is3d() && this.player.bounds(object.object);
    const a = shown && this.player.toCanvas(x0, y1, 0);
    const b = shown && this.player.toCanvas(x1, y0, 0);
    if (!(a && b)) {
      fractal.layer.hide();
      return;
    }
    const [ax = 0, ay = 0] = a;
    const [bx = 0, by = 0] = b;
    const ratio = this.canvas.width / Math.max(1, this.canvas.clientWidth);
    fractal.layer.draw(
      {
        numbers,
        pixels: [
          Math.max(1, Math.round(bx - ax)),
          Math.max(1, Math.round(by - ay)),
        ],
        rect: [ax / ratio, ay / ratio, (bx - ax) / ratio, (by - ay) / ratio],
      },
      moving
    );
    this.drawn(object, null);
  }

  /** Draws a 2D kind's part from its path, coloured per element when its
   * style reads an element's variables. */
  private livePath(
    object: LiveObject,
    build: Extract<LiveBuild, { kind: 'path' }>,
    values: readonly number[],
    style: StyleBuild | null
  ) {
    const path = build.path(values);
    if (!path) return;
    const part = object.part ?? 0;
    this.player.livePath(object.object, part, path.points, path.subpaths);
    const elements = path.elements ?? null;
    if (style?.perElement && elements) {
      const { fill, stroke } = style.rows(values, elements);
      this.player.liveColors(object.object, part, fill, stroke);
    }
    this.drawn(object, elements);
  }

  /** Notes `object` drawn again; the first time, its `hide` parts hidden. */
  private drawn(object: LiveObject, sent: Uint32Array | LiveElements | null) {
    const first = !this.redrawn.has(object);
    this.redrawn.set(object, sent);
    if (!first) return;
    for (const hidden of object.hide ?? [])
      this.player.liveHide(object.object, hidden, true);
  }

  /** Sets a live object's style for the sliders' values: what reads no
   * element variable by `liveStyle`, the rest by `liveColors` rows from the
   * elements its path last drew (drawn first at these values if it never
   * was; when its drawing moves too, `livePath` sends the rows). */
  private restyle(
    object: LiveObject,
    build: LiveBuild,
    style: StyleBuild,
    values: readonly number[],
    drawing: boolean
  ) {
    const part = object.part ?? 0;
    this.player.liveStyle(object.object, part, style.uniform(values));
    if (!style.perElement || drawing || build.kind !== 'path') return;
    const elements = this.redrawn.get(object);
    if (elements && !(elements instanceof Uint32Array)) {
      const { fill, stroke } = style.rows(values, elements);
      this.player.liveColors(object.object, part, fill, stroke);
    } else this.livePath(object, build, values, style);
  }

  /** Draws a surface's part from its mesh: its triangles only when they
   * changed (else the engine rewrites the vertices in place); no cell drawn
   * draws nothing. Returns the triangles the engine now has. */
  private liveMesh(object: LiveObject, mesh: LiveMesh) {
    const { normals, points, triangles, uvs } = mesh;
    const part = object.part ?? 0;
    if (!triangles.length) {
      this.player.liveMesh(
        object.object,
        part,
        NO_FLOATS,
        NO_FLOATS,
        NO_FLOATS,
        NO_INDEXES,
        0,
        0,
        NO_FLOATS
      );
      return triangles;
    }
    const send = (t: Uint32Array) =>
      this.player.liveMesh(
        object.object,
        part,
        points,
        normals,
        uvs,
        t,
        0,
        0,
        NO_FLOATS
      );
    if (this.redrawn.get(object) === triangles) {
      try {
        send(NO_INDEXES);
      } catch {
        // the engine let its mesh go (a newer take): sent whole again
        send(triangles);
      }
    } else send(triangles);
    return triangles;
  }

  /** Puts every object and the view back as the film has them. */
  reset() {
    this.letGo();
    this.after();
  }

  /** Where object `id` is in the scene against its target: whether it is
   * within the target's tolerance, and how far off (scene units). */
  check(id: number): { distance: number; hit: boolean } | undefined {
    const it = this.player.objects().find((o) => o.id === id);
    const b = this.player.bounds(id);
    if (!(it?.target && b)) return;
    const at = this.player.toScene((b[0] + b[2]) / 2, (b[1] + b[3]) / 2);
    if (!at) return;
    const distance = near(at, it.target);
    return { distance, hit: distance <= (it.tolerance ?? 0) };
  }

  /** Turns 3D object `id` a quarter about the world's x, y or z axis,
   * over a few frames. */
  quarter(id: number, axis: 0 | 1 | 2) {
    this.hold();
    this.spun = true;
    const steps = 12;
    let done = 0;
    const step = () => {
      if (this.failed || done === steps) return;
      done++;
      this.player.turn(id, axis, Math.PI / 2 / steps);
      this.after();
      requestAnimationFrame(step);
    };
    step();
    this.onChange();
  }

  /** Picks the next (or previous) tagged object for the keyboard; none past
   * either end, so Tab leaves the film. Whether one is picked. */
  select(direction: 1 | -1): boolean {
    this.active = performance.now();
    const list = this.shown();
    const at = list.findIndex((o) => o.id === this.selected);
    const next =
      at === -1 ? (direction === 1 ? 0 : list.length - 1) : at + direction;
    this.selected = list[next]?.id;
    this.onChange();
    return this.selected !== undefined;
  }

  /** A key for the object the keyboard holds: arrows move it (Shift-arrows,
   * or arrows on one that only turns, turn it), + and − scale it; on a 3D
   * object arrows spin it and X, Y, Z turn it a quarter; on a values object
   * arrows step its stops; Escape lets go. Whether the key was used. */
  key(key: string, shift: boolean): boolean {
    const id = this.selected;
    const it = this.object(id);
    if (id === undefined || !it) return false;
    if (key === 'Escape') {
      this.selected = undefined;
      this.onChange();
      return true;
    }
    const arrow = ARROWS[key];
    const ratio = this.canvas.width / Math.max(1, this.canvas.clientWidth);
    if (it.handles) {
      if (!arrow) return false;
      const step = arrow[0] + -arrow[1]; // right and up go on
      const at = this.stops.get(id) ?? this.valueIndex(it);
      const next = Math.min(
        (it.values?.length ?? 1) - 1,
        Math.max(0, at + step)
      );
      this.stops.set(id, next);
      this.player.stop(id, next);
    } else if (it.scale && (key === '+' || key === '=' || key === '-')) {
      this.scaleObject(id, key === '-' ? 1 / 1.1 : 1.1);
    } else if (this.is3d && it.rotate) {
      const axis = 'xyz'.indexOf(key.toLowerCase());
      if (axis !== -1) {
        this.quarter(id, axis as 0 | 1 | 2);
        return true;
      }
      if (!arrow) return false;
      this.player.spin(id, arrow[0] * 20 * ratio, arrow[1] * 20 * ratio);
      this.spun = true;
    } else {
      const from = this.poses.get(id) ?? STILL;
      if (arrow && it.rotate && (shift || !it.move)) {
        const step = ((it.step ?? 15) * Math.PI) / 180;
        const turn = arrow[0] + arrow[1]; // right and down turn clockwise
        const angle = Math.round((from.angle + turn * step) / step) * step;
        this.setPose(id, { ...from, angle });
      } else if (arrow && it.move) {
        const b = this.player.bounds(id);
        if (!b) return false;
        const centre: [number, number] = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
        // a snapped object steps a whole grid step; others 10 CSS pixels
        const by = it.snap ? this.snapPixels(it, centre) : 10 * ratio;
        const [x, y] = this.keep(it, [
          centre[0] + arrow[0] * by,
          centre[1] + arrow[1] * by,
        ]);
        this.setPose(id, {
          ...from,
          dx: from.dx + x - centre[0],
          dy: from.dy + y - centre[1],
        });
      } else return false;
    }
    this.hold();
    this.after();
    this.onChange();
    return true;
  }

  /** Canvas pixels one grid step of `it` takes at `centre`. */
  private snapPixels(it: FilmObject, centre: [number, number]): number {
    const s = this.player.toScene(centre[0], centre[1]);
    const a = s && this.player.toCanvas(s[0] ?? 0, s[1] ?? 0, s[2]);
    const b =
      s && this.player.toCanvas((s[0] ?? 0) + (it.snap ?? 1), s[1] ?? 0, s[2]);
    return a && b ? near(a, b) : 10;
  }

  /** The topmost tagged object at (x, y) canvas pixels its viewer may hold:
   * one tagged only to be drawn again live is part of the picture, so the
   * press goes through it to what lies under it. */
  private pick(x: number, y: number): number | undefined {
    const hits = this.player.pickAll(x, y);
    if (!hits.length) return;
    const objects = this.player.objects();
    return hits.find((id) => {
      const it = objects.find((o) => o.id === id);
      return it !== undefined && holdable(it);
    });
  }

  private object(id: number | undefined): FilmObject | undefined {
    return id === undefined
      ? undefined
      : this.player.objects().find((o) => o.id === id);
  }

  private scaleObject(id: number, factor: number) {
    const from = this.poses.get(id) ?? STILL;
    const scale = Math.min(4, Math.max(0.25, from.scale * factor));
    if (scale === from.scale) return;
    // Only the engine knows the object's trackball and axis rotations.
    if (this.player.scaleBy(id, scale / from.scale)) {
      this.poses.set(id, { ...from, scale });
    }
  }

  private setPose(id: number, next: Pose) {
    this.version++;
    this.poses.set(id, next);
    this.player.pose(id, next.dx, next.dy, next.angle, next.scale);
  }

  /** Where an object taken to `want` (canvas pixels) may be: on its curve,
   * inside its rectangle, on its grid, all in the scene's units. */
  private keep(it: FilmObject, want: [number, number]): [number, number] {
    if (!(it.along || it.within || it.snap)) return want;
    const s = this.player.toScene(want[0], want[1]);
    if (!s) return want;
    let p: [number, number] = [s[0] ?? 0, s[1] ?? 0];
    if (it.along) p = onLine(it.along, p);
    if (it.snap) {
      const snap = it.snap;
      p = [Math.round(p[0] / snap) * snap, Math.round(p[1] / snap) * snap];
    }
    if (it.within) {
      const [x0, y0, x1, y1] = it.within;
      p = [Math.min(x1, Math.max(x0, p[0])), Math.min(y1, Math.max(y0, p[1]))];
    }
    const c = this.player.toCanvas(p[0], p[1], s[2]);
    return c ? [c[0] ?? want[0], c[1] ?? want[1]] : want;
  }

  /** The stop of a values object's film frame: its value's nearest. */
  private valueIndex(object: FilmObject): number {
    const { value, values = [] } = object;
    if (value === undefined) return 0;
    return values.reduce(
      (best, v, k) =>
        Math.abs(v - value) < Math.abs((values[best] ?? 0) - value) ? k : best,
      0
    );
  }

  /** A values object's handle shown now, canvas pixels: its stop's, or the
   * film's own value's. */
  private handle(object: FilmObject): Float32Array | undefined {
    const index = this.stops.get(object.id) ?? this.valueIndex(object);
    const point = object.handles?.[index];
    return point && this.player.toCanvas(point[0], point[1], point[2]);
  }

  private letGo() {
    this.version++;
    this.touched = false;
    cancelAnimationFrame(this.flick);
    if (!this.moved) return;
    this.values = null;
    cancelAnimationFrame(this.liveFrame);
    this.liveFrame = 0;
    this.moving.clear();
    this.redrawn.clear();
    for (const fractal of this.fractals.values()) {
      fractal.layer.hide();
      fractal.numbers = null;
    }
    this.poses.clear();
    this.stops.clear();
    this.view = [0, 0, 1];
    this.spun = false;
    this.player.reset();
    this.player.resetView();
    this.onChange();
  }

  /** The viewer took hold: the film pauses. */
  private hold() {
    this.version++;
    this.active = performance.now();
    if (this.wanted) this.wanted.play = false;
    this.player.pause();
    this.touched = true;
  }

  /** Frees the player; returns where the film was. */
  destroy(): number {
    this.controller.abort();
    clearInterval(this.rest);
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    cancelAnimationFrame(this.flick);
    cancelAnimationFrame(this.liveFrame);
    for (const { layer } of this.fractals.values()) layer.destroy();
    this.player.pause();
    const { time } = this;
    this.player.free();
    return time;
  }

  private fail(error: unknown) {
    if (this.failed) return;
    this.failed = true;
    this.onError(error);
  }

  /** What the viewer does with the film: grabs, orbits, clicks. */
  private wire() {
    const { canvas, player } = this;
    const signal = this.controller.signal;
    const at = (e: PointerEvent | WheelEvent): [number, number] => {
      const rect = canvas.getBoundingClientRect();
      return [
        (e.clientX - rect.left) * (canvas.width / rect.width),
        (e.clientY - rect.top) * (canvas.height / rect.height),
      ];
    };
    // canvas pixels per CSS pixel
    const ratio = () => canvas.width / Math.max(1, canvas.clientWidth);
    const on = <K extends keyof HTMLElementEventMap>(
      type: K,
      hand: (event: HTMLElementEventMap[K]) => void,
      options?: AddEventListenerOptions
    ) =>
      canvas.addEventListener(
        type,
        (e) => {
          if (this.failed) return;
          this.active = performance.now();
          hand(e);
          this.after();
        },
        { ...options, signal }
      );
    // the values object whose shown handle is under (x, y), canvas pixels
    const valuesAt = (x: number, y: number) =>
      player.objects().find((o) => {
        const h = o.handles && this.handle(o);
        return h && near(h, [x, y]) / ratio() < HANDLE;
      });
    // a 3D object let go while spinning keeps turning, slowing down
    let velocity: [number, number] = [0, 0];
    const flick = (id: number) => {
      const step = () => {
        velocity = [velocity[0] * FRICTION, velocity[1] * FRICTION];
        if (this.failed || Math.hypot(...velocity) < 0.3) return;
        player.spin(id, ...velocity);
        this.after();
        this.flick = requestAnimationFrame(step);
      };
      this.flick = requestAnimationFrame(step);
    };
    let pressed: number | null = null; // one pointer at a time, or two fingers
    const fingers = new Map<number, [number, number]>();
    // two fingers on the film: a pinch scales and turns what the first held,
    // or zooms a 3D view
    const pinch = (e: PointerEvent): boolean => {
      const drag = this.drag;
      const [a, b] = [...fingers.values()];
      if (e.pointerType !== 'touch' || fingers.size !== 2 || !drag || !a || !b)
        return false;
      const id =
        drag.kind === 'pose'
          ? drag.id
          : drag.kind === 'click'
            ? this.pick((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
            : undefined;
      const it = this.object(id);
      const view = id === undefined || !it;
      if (view && !this.is3d) return false;
      canvas.setPointerCapture(e.pointerId);
      this.drag = {
        from: view ? this.view[2] : (this.poses.get(it.id) ?? STILL),
        id: view ? undefined : it.id,
        kind: 'pinch',
        mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
        span: Math.max(1, near(a, b)),
        tilt: Math.atan2(b[1] - a[1], b[0] - a[0]),
        x: a[0],
        y: a[1],
      };
      this.hold();
      return true;
    };
    const pinched = (drag: Extract<Drag, { kind: 'pinch' }>) => {
      const [a, b] = [...fingers.values()];
      if (!(a && b)) return;
      const k = near(a, b) / drag.span;
      if (typeof drag.from === 'number') {
        this.view[2] = Math.min(4, Math.max(0.4, drag.from * k));
        player.zoom(this.view[2]);
        return;
      }
      const it = this.object(drag.id);
      if (drag.id === undefined || !it) return;
      const next = { ...drag.from };
      if (it.scale)
        next.scale = Math.min(4, Math.max(0.25, drag.from.scale * k));
      if (it.rotate) {
        next.angle =
          drag.from.angle + Math.atan2(b[1] - a[1], b[0] - a[0]) - drag.tilt;
        if (it.step) {
          const step = (it.step * Math.PI) / 180;
          next.angle = Math.round(next.angle / step) * step;
        }
      }
      if (it.move) {
        next.dx += (a[0] + b[0]) / 2 - drag.mid[0];
        next.dy += (a[1] + b[1]) / 2 - drag.mid[1];
      }
      this.setPose(drag.id, next);
    };
    on('pointermove', (e) => {
      const [x, y] = at(e);
      if (fingers.has(e.pointerId)) fingers.set(e.pointerId, [x, y]);
      const drag = this.drag;
      if (drag?.kind === 'pinch') {
        pinched(drag);
        this.onChange();
        return;
      }
      if (!drag || e.pointerId !== pressed) {
        const hover = this.pick(x, y) ?? valuesAt(x, y)?.id;
        if (hover !== this.hover) {
          this.hover = hover;
          this.onChange();
        }
        // the arrow over empty film, as a video player's (Epo 2026-12-01)
        canvas.style.cursor =
          hover !== undefined || this.is3d ? 'grab' : 'default';
        return;
      }
      if (drag.kind === 'click') return; // a 2D film's empty space
      if (drag.kind === 'orbit') {
        const k = ORBIT / ratio();
        this.view[0] = drag.from[0] - (x - drag.x) * k;
        this.view[1] = Math.max(
          -1.4,
          Math.min(1.4, drag.from[1] - (y - drag.y) * k)
        );
        player.orbit(this.view[0], this.view[1]);
      } else if (drag.kind === 'spin') {
        player.spin(drag.id, x - drag.x, y - drag.y);
        this.spun = true;
        velocity = [x - drag.x, y - drag.y];
        [drag.x, drag.y] = [x, y];
      } else if (drag.kind === 'stops') {
        const it = this.object(drag.id);
        const handles = (it?.handles ?? []).map((h) =>
          player.toCanvas(h[0], h[1], h[2])
        );
        let index = 0;
        handles.forEach((h, k) => {
          if (h && near(h, [x, y]) < near(handles[index] ?? [x, y], [x, y]))
            index = k;
        });
        if (this.stops.get(drag.id) !== index) {
          this.stops.set(drag.id, index);
          player.stop(drag.id, index);
        }
      } else if (drag.turn) {
        const it = this.object(drag.id);
        const [cx, cy] = drag.centre;
        let angle =
          drag.from.angle +
          Math.atan2(y - cy, x - cx) -
          Math.atan2(drag.y - cy, drag.x - cx);
        if (it?.step) {
          const step = (it.step * Math.PI) / 180;
          angle = Math.round(angle / step) * step;
        }
        this.setPose(drag.id, { ...drag.from, angle });
      } else {
        const it = this.object(drag.id);
        const [cx, cy] = drag.centre;
        const want: [number, number] = [cx + x - drag.x, cy + y - drag.y];
        const [tx, ty] = it ? this.keep(it, want) : want;
        this.setPose(drag.id, {
          ...drag.from,
          dx: drag.from.dx + tx - cx,
          dy: drag.from.dy + ty - cy,
        });
      }
      this.onChange();
    });
    on('pointerdown', (e) => {
      if (e.pointerType === 'touch') fingers.set(e.pointerId, at(e));
      if (pressed !== null) {
        if (pinch(e)) this.onChange();
        return;
      }
      if (e.button !== 0 || !e.isPrimary) return;
      pressed = e.pointerId;
      this.selected = undefined;
      canvas.setPointerCapture(e.pointerId);
      const [x, y] = at(e);
      cancelAnimationFrame(this.flick);
      const id = this.pick(x, y);
      const it = this.object(id);
      const is3d = this.is3d;
      const values = id === undefined ? valuesAt(x, y) : undefined;
      if (values) {
        this.drag = { id: values.id, kind: 'stops', x, y };
        this.hold();
      } else if (id === undefined || !it) {
        this.drag = is3d
          ? {
              from: [this.view[0], this.view[1]],
              kind: 'orbit',
              playing: player.playing,
              x,
              y,
            }
          : { kind: 'click', x, y };
        if (is3d) this.hold();
      } else if (is3d && it.rotate) {
        this.drag = { id, kind: 'spin', x, y };
        this.hold();
      } else {
        const b = player.bounds(id) ?? [x, y, x, y];
        const pivot =
          it.pivot && player.toCanvas(it.pivot[0], it.pivot[1], it.pivot[2]);
        this.drag = {
          centre: pivot
            ? [pivot[0] ?? x, pivot[1] ?? y]
            : [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2],
          from: this.poses.get(id) ?? STILL,
          id,
          kind: 'pose',
          turn: it.rotate && (e.shiftKey || !it.move),
          x,
          y,
        };
        this.hold();
      }
      if (this.drag.kind !== 'click') canvas.style.cursor = 'grabbing';
      this.onChange();
    });
    const end = (e: PointerEvent, cancelled: boolean) => {
      fingers.delete(e.pointerId);
      if (this.drag?.kind === 'pinch') {
        // either finger lifting ends the pinch; the other does nothing more
        this.drag = null;
        pressed = null;
        this.onChange();
        return;
      }
      if (e.pointerId !== pressed) return;
      pressed = null;
      const drag = this.drag;
      this.drag = null;
      // a press that barely moved: a click, on empty film or a still 3D view
      if (!cancelled && drag) {
        const [x, y] = at(e);
        const still = Math.hypot(x - drag.x, y - drag.y) / ratio() < CLICK_SLOP;
        if (drag.kind === 'click' && still) this.onToggle();
        // the press paused a playing film: that was the click
        if (drag.kind === 'orbit' && still) {
          this.touched = this.moved;
          if (!drag.playing) this.onToggle();
        }
        if (drag.kind === 'spin' && !still) flick(drag.id);
      }
      canvas.style.cursor =
        this.hover !== undefined || this.is3d ? 'grab' : 'default';
      this.onChange();
    };
    on('pointerup', (e) => end(e, false));
    on('pointercancel', (e) => end(e, true));
    on('pointerleave', () => {
      if (this.hover === undefined) return;
      this.hover = undefined;
      this.onChange();
    });
    on(
      'wheel',
      (e) => {
        const [x, y] = at(e);
        const id = this.pick(x, y);
        const it = this.object(id);
        // pixels, lines (as a window's), pages
        const unit = [1, 20, canvas.clientHeight][e.deltaMode] ?? 1;
        const factor = Math.exp(-e.deltaY * unit * 0.002);
        if (id !== undefined && it?.scale) {
          e.preventDefault();
          this.hold();
          this.scaleObject(id, factor);
        } else if (!it && this.is3d) {
          e.preventDefault();
          this.hold();
          this.view[2] = Math.min(4, Math.max(0.4, this.view[2] * factor));
          player.zoom(this.view[2]);
        } else return;
        this.onChange();
      },
      { passive: false }
    );
    // drawn at the size the page shows it, in the screen's own pixels, up to
    // the film's own
    const resize = new ResizeObserver(([entry]) => {
      const css = entry?.contentBoxSize[0];
      if (!(entry && css) || this.failed) return;
      const device = entry.devicePixelContentBoxSize?.[0];
      this.size(
        css.inlineSize,
        device ? device.inlineSize : css.inlineSize * devicePixelRatio,
        device ? device.blockSize : css.blockSize * devicePixelRatio
      );
      this.resized = true;
      this.after();
    });
    resize.observe(canvas);
    // out of sight it draws nothing (its clock and sound go on)
    const visibility = new IntersectionObserver(([entry]) => {
      if (!entry || this.failed) return;
      player.hide(!entry.isIntersecting);
      this.after();
    });
    visibility.observe(this.box);
    signal.addEventListener(
      'abort',
      () => {
        resize.disconnect();
        visibility.disconnect();
      },
      { once: true }
    );
  }

  /** What the player asks, its cursor, and its next picture when due. */
  private after() {
    if (this.failed || this.controller.signal.aborted) return;
    const { player } = this;
    clearTimeout(this.timer);
    let wake: number;
    try {
      wake = player.wake();
    } catch (error) {
      this.fail(error);
      return;
    }
    if (wake === 0) this.frame ||= requestAnimationFrame(() => this.draw());
    else if (wake > 0) this.timer = setTimeout(() => this.after(), wake);
  }

  private draw() {
    this.frame = 0;
    try {
      this.player.draw();
    } catch (error) {
      this.fail(error);
      return;
    }
    this.onDrawn?.();
    this.onDrawn = undefined;
    // a fractal's canvas follows the film's size, once a frame of that size
    // is drawn (`toCanvas` maps through the frame drawn last)
    if (this.resized) {
      this.resized = false;
      for (const [object, { numbers }] of this.fractals)
        if (numbers) this.drawFractal(object, numbers, false);
    }
    // a still frame's objects (their halos, FilmPlayer) may have moved
    if (!this.player.playing) this.onChange();
    // a finger on a film with something to hold (or a 3D view) is the
    // film's; on any other it scrolls the page
    const touch =
      this.player.is3d() || this.player.objects().length > 0 ? 'none' : 'pan-y';
    if (touch !== this.touchAction) {
      this.touchAction = touch;
      this.canvas.style.touchAction = touch;
    }
    this.after();
  }
}
