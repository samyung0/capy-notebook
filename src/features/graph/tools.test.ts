import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as limits from '@/api/limits.generated';
import { graphFull } from '@/features/questions/graph';
import type { GraphElement, Vec } from './model';
import {
  type Formula,
  freePointName,
  graphTools,
  type ShapeHold,
  type ToolHost,
} from './tools';

/** A canvas box at the page's top left, its events sent by hand. */
class Canvas extends EventTarget {
  style = { cursor: '' };
}

/** Text 8 px a character, as a canvas measures it. */
const ctx = {
  font: '',
  measureText: (text: string) => ({ width: text.length * 8 }),
};

let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.push(callback);
    return frames.length;
  });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  frames = [];
});

/** The tools over a 400 × 400 graph at 40 px a unit, (0, 10) at its top left,
 * so a unit is 40 px and the grid's points land on halves. */
function setup(
  start: GraphElement[] = [],
  options: {
    blank?: boolean;
    full?: boolean;
    measures?: boolean;
    shape?: ShapeHold;
  } = {}
) {
  const canvas = new Canvas();
  const state = {
    elements: start,
    formula: null as null | {
      done: (latex: string) => void;
      near: Formula | null;
    },
    label: null as string | null,
    refused: 0,
    writes: 0,
  };
  const host: ToolHost = {
    accent: () => '#7c5cff',
    blank: () => Boolean(options.blank),
    canvas: canvas as unknown as HTMLCanvasElement,
    changed: () => undefined,
    ctx: ctx as unknown as CanvasRenderingContext2D,
    dark: () => false,
    elements: () => state.elements,
    formula: (near, _at, done) => {
      state.formula = { done, near };
    },
    full: () => Boolean(options.full),
    labelText: () => state.label,
    local: (event) => [event.clientX, event.clientY],
    measures: () => options.measures ?? true,
    polar: () => false,
    redraw: () => undefined,
    refused: () => {
      state.refused++;
    },
    shape: () => options.shape ?? null,
    size: () => ({ h: 400, w: 400 }),
    trail: { add() {}, draw() {}, end() {}, start() {} },
    view: () => ({ left: 0, ppuX: 40, ppuY: 40, top: 10 }),
    write: (next) => {
      state.elements = next;
      state.writes++;
    },
  };
  const tools = graphTools(host);
  tools.attach();
  const send = (type: string, [x, y]: Vec, fields: object = {}) =>
    canvas.dispatchEvent(
      Object.assign(new Event(type), {
        altKey: false,
        button: 0,
        buttons: type === 'pointerup' ? 0 : 1,
        clientX: x,
        clientY: y,
        pointerId: 1,
        pointerType: 'mouse',
        shiftKey: false,
        ...fields,
      })
    );
  /** A click at a pixel. */
  const click = (at: Vec, fields?: object) => {
    send('pointerdown', at, fields);
    send('pointerup', at, fields);
  };
  /** A press dragged from one pixel to another. */
  const drag = (from: Vec, to: Vec, fields?: object) => {
    send('pointerdown', from, fields);
    send('pointermove', [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], fields);
    send('pointermove', to, fields);
    send('pointerup', to, fields);
  };
  return { click, drag, send, state, tools };
}

/** A pixel for a point on the plane. */
const px = (x: number, y: number): Vec => [x * 40, (10 - y) * 40];

describe('drawing tools', () => {
  it('places a point on the grid', () => {
    const { click, state, tools } = setup();
    tools.pick('point');
    click([41, 362]);
    expect(state.elements).toMatchObject([
      { coords: [1, 1], name: 'A', type: 'point' },
    ]);
    // Point stays on, as AFFiNE's pen does.
    expect(tools.tool()).toBe('point');
  });

  it('names each point it places with the next free name', () => {
    const { click, state, tools } = setup([
      { coords: [0, 0], id: 'a', name: 'A', type: 'point' },
      { coords: [0, 1], id: 'c', name: 'C', type: 'point' },
    ]);
    tools.pick('point');
    click(px(2, 2));
    click(px(3, 3));
    expect(
      state.elements.map((element) => 'name' in element && element.name)
    ).toEqual(['A', 'C', 'B', 'D']);
  });

  it('names points past Z with a subscript', () => {
    const letters = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
    const named = (names: string[]) =>
      names.map(
        (name): GraphElement => ({
          coords: [0, 0],
          id: name,
          name,
          type: 'point',
        })
      );
    expect(freePointName(named(letters))).toBe('A_1');
    expect(
      freePointName(named([...letters, ...letters.map((l) => `${l}_1`)]))
    ).toBe('A_2');
  });

  it('draws a line and a vector from one click to the next, then goes back to Select', () => {
    const { click, state, tools } = setup();
    tools.pick('line');
    click(px(1, 1));
    click(px(3, 2));
    tools.pick('vector');
    click(px(0, 0));
    click(px(2, 0));
    expect(state.elements).toMatchObject([
      {
        coords: [
          [1, 1],
          [3, 2],
        ],
        type: 'polyline',
      },
      {
        arrow: true,
        coords: [
          [0, 0],
          [2, 0],
        ],
        type: 'polyline',
      },
    ]);
    expect(tools.tool()).toBe('select');
  });

  it('draws a curve through its clicks until the last is clicked again', () => {
    const { click, state, tools } = setup();
    tools.pick('curve');
    for (const at of [px(0, 0), px(1, 2), px(2, 0), px(2, 0)]) click(at);
    expect(state.elements).toMatchObject([
      {
        coords: [
          [0, 0],
          [1, 2],
          [2, 0],
        ],
        type: 'curve',
      },
    ]);
    expect(tools.finishLabel()).toBeNull();
  });

  it('ends a curve at the most points a graph keeps', () => {
    const { click, state, tools } = setup();
    tools.pick('curve');
    for (let i = 0; i < limits.QUESTION_GRAPH_PATH_MAX + 5; i++)
      click(px((i % 10) / 2, Math.floor(i / 10) / 2));
    const [curve] = state.elements;
    expect(curve.type === 'curve' && curve.coords.length).toBe(
      limits.QUESTION_GRAPH_PATH_MAX
    );
  });

  it('places a circle a grid step round, or as wide as it is dragged', () => {
    const { click, drag, state, tools } = setup();
    tools.pick('ellipse');
    click(px(1, 1));
    tools.pick('ellipse');
    drag(px(5, 5), px(8, 5));
    expect(state.elements).toMatchObject([
      { center: [1, 1], radii: [2, 2], type: 'ellipse' },
      { center: [5, 5], radii: [3, 3], type: 'ellipse' },
    ]);
  });

  it('types a label where it is clicked, then goes back to Select', () => {
    const { click, state, tools } = setup();
    tools.pick('label');
    click(px(2, 3));
    expect(tools.typing()).toMatchObject({ at: [2, 3], text: '' });
    state.label = ' Area ';
    tools.commitLabel();
    expect(state.elements).toMatchObject([
      { coords: [2, 3], text: 'Area', type: 'text' },
    ]);
    expect(tools.tool()).toBe('select');
  });

  it('places a formula once typed, and empties an old one away', () => {
    const { click, state, tools } = setup();
    tools.pick('formula');
    click(px(2, 3));
    state.formula?.done('x^2');
    expect(state.elements).toMatchObject([
      { coords: [2, 3], latex: 'x^2', type: 'formula' },
    ]);
    tools.pick('formula');
    click(px(2, 3));
    expect(state.formula?.near?.latex).toBe('x^2');
    state.formula?.done('');
    expect(state.elements).toEqual([]);
  });

  it('turns a new element away at the cap', () => {
    const { click, state, tools } = setup([], { full: true });
    tools.pick('point');
    click(px(1, 1));
    expect(state.elements).toEqual([]);
    expect(state.refused).toBe(1);
  });

  it('adds nothing to a canvas plane two adds merged past the cap (Epo 2026-11-22)', () => {
    const many: GraphElement[] = Array.from(
      { length: limits.QUESTION_GRAPH_ELEMENTS_MAX + 1 },
      (_, i) => ({ coords: [i, -100], id: `P${i}`, type: 'point' })
    );
    const { click, state, tools } = setup(many, {
      full: graphFull(many.length),
    });
    tools.pick('point');
    click(px(1, 1));
    expect(state.elements).toBe(many);
    expect(state.refused).toBe(1);
  });
});

/** Points by name, for the geometry tools to land on. */
const at = (name: string, coords: Vec): GraphElement => ({
  coords,
  id: name,
  name,
  type: 'point',
});

describe('geometry tools (Epo 2026-12-05)', () => {
  it('joins a segment to the point it lands on and names a new one, in one write', () => {
    const { click, state, tools } = setup([at('A', [1, 1])]);
    tools.pick('segment');
    click([px(1, 1)[0] + 5, px(1, 1)[1] - 4]);
    click(px(3, 4));
    const [, fresh, segment] = state.elements;
    expect(fresh).toMatchObject({ coords: [3, 4], name: 'B', type: 'point' });
    expect(segment).toMatchObject({ points: ['A', fresh.id], type: 'segment' });
    expect(state.writes).toBe(1);
    expect(tools.tool()).toBe('select');
  });

  it('closes a polygon on its first point and writes it with its corners', () => {
    const { click, state, tools } = setup();
    tools.pick('polygon');
    for (const corner of [px(0, 0), px(4, 0), px(4, 3), px(0, 0)])
      click(corner);
    const corners = state.elements.filter(({ type }) => type === 'point');
    expect(corners.map((point) => 'name' in point && point.name)).toEqual([
      'A',
      'B',
      'C',
    ]);
    expect(state.elements.at(-1)).toMatchObject({
      points: corners.map(({ id }) => id),
      type: 'polygon',
    });
    expect(state.writes).toBe(1);
  });

  it('marks every corner of a polygon clicked inside, reflex where it turns in', () => {
    const { click, state, tools } = setup([
      at('A', [0, 0]),
      at('B', [4, 0]),
      at('C', [2, 1]),
      at('D', [2, 4]),
      { id: 'shape', points: ['A', 'B', 'C', 'D'], type: 'polygon' },
    ]);
    tools.pick('angle');
    click(px(1, 1));
    expect(state.elements.slice(5)).toMatchObject([
      { measure: true, points: ['D', 'A', 'B'], type: 'angle' },
      { measure: true, points: ['A', 'B', 'C'], type: 'angle' },
      { measure: true, points: ['B', 'C', 'D'], reflex: true, type: 'angle' },
      { measure: true, points: ['C', 'D', 'A'], type: 'angle' },
    ]);
    expect(state.writes).toBe(1);
  });

  it('builds an angle on three points, unmeasured on an answer board', () => {
    const { click, state, tools } = setup(
      [at('A', [0, 0]), at('B', [4, 0]), at('C', [0, 3])],
      { measures: false }
    );
    tools.pick('angle');
    for (const corner of [px(0, 3), px(0, 0), px(4, 0)]) click(corner);
    expect(state.elements[3]).toEqual({
      id: expect.any(String),
      points: ['C', 'A', 'B'],
      type: 'angle',
    });
  });

  it('sizes a circle from its centre to a second click, keeping no point there', () => {
    const { click, state, tools } = setup();
    tools.pick('circle');
    click(px(2, 2));
    click(px(5, 6));
    const [centre, circle] = state.elements;
    expect(state.elements).toHaveLength(2);
    expect(centre).toMatchObject({ coords: [2, 2], name: 'A' });
    expect(circle).toMatchObject({ center: centre.id, radius: 5 });
  });

  it('lands off the grid on blank paper', () => {
    const { click, state, tools } = setup([], { blank: true });
    tools.pick('segment');
    click([46, 362]);
    click(px(3, 4));
    const [first] = state.elements;
    const coords = first.type === 'point' ? first.coords : [0, 0];
    expect(coords[0]).toBeCloseTo(1.15);
    expect(coords[1]).toBeCloseTo(0.95);
  });

  it('carries on a construction whose point Undo took away', () => {
    const { click, state, tools } = setup([at('A', [1, 1])]);
    tools.pick('segment');
    click(px(1, 1));
    state.elements = [];
    click(px(3, 4));
    expect(state.elements).toEqual([]);
    click(px(5, 4));
    expect(state.elements.at(-1)).toMatchObject({ type: 'segment' });
    expect(state.elements).toHaveLength(3);
  });

  it('keeps a polygon of three corners on Escape and on leaving', () => {
    const { click, state, tools } = setup();
    tools.pick('polygon');
    for (const corner of [px(0, 0), px(4, 0), px(4, 3)]) click(corner);
    tools.escape();
    expect(state.elements.at(-1)).toMatchObject({ type: 'polygon' });
    tools.pick('polygon');
    for (const corner of [px(5, 5), px(8, 5), px(8, 8)]) click(corner);
    tools.leave();
    expect(
      state.elements.filter(({ type }) => type === 'polygon')
    ).toHaveLength(2);
  });

  it('picks an angle within its own sweep, two at one corner apart', () => {
    const { click, tools } = setup([
      at('O', [5, 5]),
      at('R', [7, 5]),
      at('U', [5, 7]),
      at('L', [3, 5]),
      { id: 'first', points: ['R', 'O', 'U'], type: 'angle' },
      { id: 'second', points: ['U', 'O', 'L'], type: 'angle' },
    ]);
    const [x, y] = px(5, 5);
    const off = 24 * Math.SQRT1_2;
    click([x + off, y - off]);
    expect(tools.chosen()).toMatchObject({ id: 'first' });
    click([x - off, y - off]);
    expect(tools.chosen()).toMatchObject({ id: 'second' });
  });

  it('drags a mark on blank paper to a tenth of a step, as a click lands', () => {
    const { drag, state } = setup(
      [
        at('A', [1, 1]),
        at('B', [5, 1]),
        { id: 'AB', points: ['A', 'B'], type: 'segment' },
      ],
      { blank: true }
    );
    const [x, y] = px(3, 1);
    drag([x, y], [x + 16.5, y - 10.3]);
    const [a] = state.elements;
    const coords = a.type === 'point' ? a.coords : [0, 0];
    expect(coords[0]).toBeCloseTo(1.4, 9);
    expect(coords[1]).toBeCloseTo(1.25, 9);
  });

  it('picks the one mark Select has chosen for its bar', () => {
    const { click, tools } = setup([
      at('A', [1, 1]),
      at('B', [5, 1]),
      { id: 'AB', points: ['A', 'B'], type: 'segment' },
    ]);
    click(px(3, 1));
    expect(tools.chosen()).toMatchObject({ id: 'AB' });
  });
});

describe("an arc's end on its circle (Epo 2026-12-06, E1)", () => {
  const coordsOf = (elements: GraphElement[], id: string) => {
    const point = elements.find((element) => element.id === id);
    return point?.type === 'point' ? point.coords : null;
  };
  const sector: GraphElement[] = [
    at('A', [2, 2]),
    at('B', [5, 2]),
    at('C', [2, 5]),
    { center: 'A', id: 'S', points: ['B', 'C'], type: 'sector' },
  ];

  it('puts a new end on the circle through the start, in the direction clicked', () => {
    const { click, state, tools } = setup([at('A', [2, 2]), at('B', [5, 2])]);
    tools.pick('sector');
    click(px(2, 2));
    click(px(5, 2));
    click(px(3, 6));
    const end = state.elements[2];
    expect(end).toMatchObject({ type: 'point' });
    const [x, y] = end.type === 'point' ? end.coords : [0, 0];
    expect(Math.hypot(x - 2, y - 2)).toBeCloseTo(3, 3);
    expect((y - 2) / (x - 2)).toBeCloseTo(4, 2);
  });

  it('slides a dragged end round the circle, and carries it when the start moves', () => {
    const { drag, state } = setup(sector);
    drag(px(2, 5), px(-1, 6));
    const slid = coordsOf(state.elements, 'C') ?? [0, 0];
    expect(Math.hypot(slid[0] - 2, slid[1] - 2)).toBeCloseTo(3, 3);
    expect((slid[1] - 2) / (slid[0] - 2)).toBeCloseTo(-4 / 3, 2);
    drag(px(5, 2), px(4, 2));
    const carried = coordsOf(state.elements, 'C') ?? [0, 0];
    expect(Math.hypot(carried[0] - 2, carried[1] - 2)).toBeCloseTo(2, 3);
    expect((carried[1] - 2) / (carried[0] - 2)).toBeCloseTo(-4 / 3, 2);
  });
});

describe("a shape's marks (Epo 2026-12-06, N1)", () => {
  // A circle of radius 2 round (5, 5), its centre O ready-made and not stored.
  const kept: string[] = [];
  const hold: ShapeHold = {
    fixed: (id) => id === 'O',
    keep: (id) => kept.push(id),
    pin: ([x, y], id) => {
      if (id === 'O') return [5, 5];
      const d = Math.hypot(x - 5, y - 5) || 1;
      return [5 + ((x - 5) / d) * 2, 5 + ((y - 5) / d) * 2];
    },
    tools: ['select', 'point', 'segment', 'erase'],
  };
  const centre: GraphElement[] = [
    { coords: [5, 5], id: 'O', name: 'O', type: 'point' },
  ];

  it('lands a new point on the outline, wherever it is clicked', () => {
    const { click, state, tools } = setup(centre, { shape: hold });
    tools.pick('point');
    click(px(9, 5));
    expect(state.elements[1]).toMatchObject({ coords: [7, 5], type: 'point' });
  });

  it('keeps a ready-made point where it is, and slides any other round', () => {
    const { drag, state } = setup(
      [...centre, { coords: [7, 5], id: 'A', name: 'A', type: 'point' }],
      { shape: hold }
    );
    drag(px(5, 5), px(6, 6));
    expect(state.writes).toBe(0);
    drag(px(7, 5), px(5, 9));
    expect(state.elements[1]).toMatchObject({ coords: [5, 7] });
  });

  it('stores a ready-made point a Point press lands on, adding none over it', () => {
    kept.length = 0;
    const { click, state, tools } = setup(centre, { shape: hold });
    tools.pick('point');
    click(px(5, 5));
    expect(kept).toEqual(['O']);
    expect(state.writes).toBe(0);
  });

  it('joins the point a press past it lands on, rather than doubling it', () => {
    const { click, state, tools } = setup(
      [...centre, { coords: [7, 5], id: 'A', name: 'A', type: 'point' }],
      { shape: hold }
    );
    tools.pick('segment');
    click(px(12, 5));
    click(px(5, 12));
    expect(state.elements).toHaveLength(4);
    expect(state.elements[3]).toMatchObject({
      points: ['A', expect.any(String)],
      type: 'segment',
    });
  });

  it('leaves a ready-made point not stored to the eraser, taking only what stands on it', () => {
    const { drag, state, tools } = setup(
      [
        ...centre,
        { coords: [7, 5], id: 'A', name: 'A', type: 'point' },
        { id: 'OA', points: ['O', 'A'], type: 'segment' },
      ],
      { shape: hold }
    );
    tools.pick('erase');
    drag(px(5, 5), px(5, 5.1));
    expect(state.elements.map(({ id }) => id)).toEqual(['O', 'A']);
  });

  it('offers only its own tools by key', () => {
    const { tools } = setup(centre, { shape: hold });
    expect(tools.shortcut('W')).toBe(false);
    expect(tools.shortcut('S')).toBe(true);
    expect(tools.tool()).toBe('segment');
  });
});

const named: GraphElement[] = [
  { coords: [1, 1], id: 'A', name: 'A', type: 'point' },
  { coords: [5, 1], id: 'B', name: 'B', type: 'point' },
  { id: 'AB', points: ['A', 'B'], type: 'segment' },
  {
    coords: [
      [0, 6],
      [4, 6],
    ],
    id: 'line',
    type: 'polyline',
  },
];

describe('eraser', () => {
  it('takes what its ring passes over, and what is built on an erased point', () => {
    const { drag, state, tools } = setup(named);
    tools.pick('erase');
    drag(px(1, 6), px(1, 5.5));
    expect(state.elements.map(({ id }) => id)).toEqual(['A', 'B', 'AB']);
    drag(px(1, 1), px(1, 0.9));
    expect(state.elements.map(({ id }) => id)).toEqual(['B']);
  });
});

describe('select', () => {
  it('picks a mark by its stroke and moves it on the grid in one write', () => {
    const { click, drag, state, tools } = setup(named);
    click(px(2, 6.1));
    expect(tools.selected('line')).toBe(true);
    drag(px(2, 6), px(3.1, 7));
    expect(state.writes).toBe(1);
    expect(state.elements[3]).toMatchObject({
      coords: [
        [1, 7],
        [5, 7],
      ],
    });
  });

  it('moves a segment by the points it is built on', () => {
    const { drag, state } = setup(named);
    drag(px(3, 1), px(3, 2));
    expect(state.elements.slice(0, 2)).toMatchObject([
      { coords: [1, 2] },
      { coords: [5, 2] },
    ]);
  });

  it('boxes what it touches on empty paper, and Delete takes them with what is built on them', () => {
    const { drag, state, tools } = setup(named);
    drag(px(0.5, 0.5), px(1.5, 1.5));
    expect(tools.selected('A')).toBe(true);
    expect(tools.selected('B')).toBe(false);
    expect(tools.deleteSelected()).toBe(true);
    expect(state.elements.map(({ id }) => id)).toEqual(['B', 'line']);
  });

  it("shows a curve point's handles and bends the curve with one", () => {
    const curve: GraphElement = {
      coords: [
        [0, 0],
        [2, 2],
        [4, 0],
      ],
      id: 'c',
      type: 'curve',
    };
    const { click, drag, state } = setup([curve]);
    click(px(2, 2));
    // The point's out handle, on the smooth curve's tangent to the right.
    const [, out] = [
      [4 / 3, 2],
      [8 / 3, 2],
    ];
    drag(px(out[0], out[1]), px(out[0], 3));
    const [bent] = state.elements;
    expect(bent.type === 'curve' && bent.handles?.[1][1][1]).toBeCloseTo(3);
    // Its twin turns with it, at its own length: the point stays smooth.
    expect(bent.type === 'curve' && bent.handles?.[1][0][1]).toBeCloseTo(
      2 - 2 / 3 / Math.hypot(2 / 3, 1)
    );
  });
});
