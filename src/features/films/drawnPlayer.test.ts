import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from './engine';
import type { LiveObject, Slider } from './live';

const { document, Event } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
class Observer {
  observe() {}
  disconnect() {}
}
Object.assign(globalThis, {
  devicePixelRatio: 1,
  document,
  IntersectionObserver: Observer,
  ResizeObserver: Observer,
});
const { DrawnPlayer } = await import('./drawnPlayer');

/** An engine player that answers as a paused 2D film and records every call. */
function fakeEngine() {
  const calls: [string, unknown[]][] = [];
  const answers: Record<string, unknown> = {
    duration: 10,
    is3d: () => false,
    objects: () => [],
    pickAll: () => new Uint32Array(0),
    playing: false,
    rate: 1,
    time: 0,
    toCanvas: (x: number, y: number) => new Float32Array([x, y]),
  };
  let failEmptyMesh = false;
  const player = new Proxy(
    {},
    {
      get: (_, key: string) =>
        key in answers && typeof answers[key] !== 'function'
          ? answers[key]
          : (...args: unknown[]) => {
              calls.push([key, args]);
              if (
                key === 'liveMesh' &&
                failEmptyMesh &&
                (args[5] as Uint32Array).length === 0
              )
                throw new Error('mesh let go');
              const answer = answers[key];
              return typeof answer === 'function' ? answer(...args) : 0;
            },
      set: (_, key: string, value: unknown) => {
        calls.push([`set ${key}`, [value]]);
        return true;
      },
    }
  );
  // a constructor returning an object makes `new` give that object
  const engine = {
    Player: class {
      constructor() {
        // biome-ignore lint/correctness/noConstructorReturn: the recording proxy stands in
        return player;
      }
    },
  } as unknown as Engine;
  return {
    answers,
    calls,
    engine,
    failEmptyMesh: () => {
      failEmptyMesh = true;
    },
    named: (name: string) => calls.filter(([key]) => key === name),
  };
}

const slider = (name: string): Slider => ({
  digits: 2,
  label: name,
  max: 2,
  min: 0,
  name,
  value: 1,
});

let frames: FrameRequestCallback[] = [];
const flush = () => {
  const run = frames;
  frames = [];
  for (const frame of run) frame(0);
};

function drawnPlayer(
  engine: Engine,
  canvas = document.createElement('canvas') as HTMLCanvasElement
) {
  const box = document.createElement('div');
  canvas.getBoundingClientRect = () =>
    ({ height: 360, left: 0, top: 0, width: 640 }) as DOMRect;
  box.append(canvas);
  return new DrawnPlayer(engine, box, canvas, 1280, 0, {
    onChange: () => undefined,
    onDrawn: () => undefined,
    onError: (error) => {
      throw error;
    },
    onRest: () => undefined,
    onToggle: () => undefined,
  });
}

it('scales a spun object from its current pose with the wheel and keyboard', () => {
  const fake = fakeEngine();
  Object.assign(fake.answers, {
    bounds: () => [0, 0, 100, 100],
    is3d: () => true,
    objects: () => [{ id: 7, rotate: true, scale: true }],
    pickAll: () => new Uint32Array([7]),
    scaleBy: () => true,
    toCanvas: (x: number, y: number, z: number) => [x, y + z],
    wake: () => -1,
  });
  const canvas = document.createElement('canvas') as HTMLCanvasElement;
  const player = drawnPlayer(fake.engine, canvas);
  player.select(1);
  player.key('ArrowRight', false);
  expect(fake.named('spin')).toHaveLength(1);
  const wheel = new Event('wheel');
  canvas.dispatchEvent(
    Object.assign(wheel, {
      clientX: 50,
      clientY: 50,
      deltaMode: 0,
      deltaY: -1000,
    })
  );
  player.key('-', false);
  expect(fake.named('scaleBy').map(([, args]) => args)).toEqual([
    [7, 4],
    [7, 1 / 1.1],
  ]);
});

describe('DrawnPlayer live objects', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
      frames.push(frame);
      return frames.length;
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    frames = [];
  });

  it('restyles without a new path when only its style reads the slider', () => {
    const fake = fakeEngine();
    const player = drawnPlayer(fake.engine);
    const graph = {
      kind: 'graph',
      map: [1, 0, 0, 0, 1, 0],
      object: 3,
      part: 0,
      samples: 50,
      style: { stroke_opacity: ['*', 'b', 0.5] },
      x: [-1, 1],
      y: ['*', 'a', 'x'],
    } as LiveObject;
    player.setLive([slider('a'), slider('b')], [graph]);
    player.slide(1, 2);
    flush();
    expect(fake.named('livePath')).toHaveLength(0);
    const [[, [id, part, values]]] = fake.named('liveStyle');
    expect([id, part, (values as Float32Array)[7]]).toEqual([3, 0, 1]);
  });

  it('rewrites a surface in place, and sends it whole once the engine lets it go', () => {
    const fake = fakeEngine();
    const player = drawnPlayer(fake.engine);
    const surface = {
      grid: [4, 4],
      kind: 'surface',
      map: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
      object: 5,
      part: 0,
      x: [-1, 1],
      y: [-1, 1],
      z: ['*', 'a', 'x'],
    } as LiveObject;
    player.setLive([slider('a')], [surface]);
    const triangles = () =>
      fake.named('liveMesh').map(([, args]) => (args[5] as Uint32Array).length);
    player.slide(0, 1.5);
    flush();
    player.slide(0, 0.5);
    flush();
    expect(triangles()).toEqual([96, 0]);
    fake.failEmptyMesh();
    player.slide(0, 0.25);
    flush();
    expect(triangles()).toEqual([96, 0, 0, 96]);
  });
});

describe('DrawnPlayer while the film arrives', () => {
  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps a seek past what has arrived and goes there, playing on, once it has', () => {
    const fake = fakeEngine();
    fake.answers.duration = 2;
    const player = drawnPlayer(fake.engine);
    player.feed(new Uint8Array(1), false);
    player.time = 6;
    // not gone to yet: the engine is paused where it was
    expect(fake.named('set time')).toHaveLength(0);
    expect(fake.named('pause')).toHaveLength(1);
    expect(player.time).toBe(6);
    expect(player.playing).toBe(false);
    player.play(8);
    expect(fake.named('play')).toHaveLength(0);
    expect(player.playing).toBe(true);

    fake.answers.duration = 5;
    player.feed(new Uint8Array(1), false);
    expect(fake.named('set time')).toHaveLength(0);

    fake.answers.duration = 7;
    player.feed(new Uint8Array(1), false);
    expect(fake.named('set time')).toEqual([['set time', [6]]]);
    expect(fake.named('holdAt').at(-1)).toEqual(['holdAt', [8]]);
    expect(fake.named('play')).toHaveLength(1);
  });

  it('seeks at once within what has arrived, and anywhere once the film is whole', () => {
    const fake = fakeEngine();
    fake.answers.duration = 2;
    const player = drawnPlayer(fake.engine);
    player.feed(new Uint8Array(1), false);
    player.time = 1.5;
    expect(fake.named('set time')).toEqual([['set time', [1.5]]]);
    player.feed(new Uint8Array(1), true);
    // a film's length runs a hair past its last frame's start
    player.time = 2.02;
    expect(fake.named('set time').at(-1)).toEqual(['set time', [2.02]]);
  });
});
