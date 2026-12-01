import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Engine } from './engine';
import type { LiveObject, Slider } from './live';

const { document } = parseHTML('<!doctype html><html><body></body></html>');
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
      set: () => true,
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

function drawnPlayer(engine: Engine) {
  const box = document.createElement('div');
  const canvas = document.createElement('canvas') as HTMLCanvasElement;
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
