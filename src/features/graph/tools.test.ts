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
    full?: boolean;
    grid?: boolean;
    ppuY?: number;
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
    /** Each write's `join`. */
    joins: [] as boolean[],
    label: null as string | null,
    refused: 0,
    writes: 0,
  };
  const host: ToolHost = {
    accent: () => '#7c5cff',
    canvas: canvas as unknown as HTMLCanvasElement,
    changed: () => undefined,
    ctx: ctx as unknown as CanvasRenderingContext2D,
    dark: () => false,
    elements: () => state.elements,
    formula: (near, _at, done) => {
      state.formula = { done, near };
    },
    full: () => Boolean(options.full),
    grid: () => options.grid ?? true,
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
    view: () => ({ left: 0, ppuX: 40, ppuY: options.ppuY ?? 40, top: 10 }),
    write: (next, join) => {
      state.elements = next;
      state.joins.push(Boolean(join));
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

/** A shape's figure with no outline of its own: no grid to land on. */
const anyShape: ShapeHold = {
  fixed: () => false,
  keep: () => undefined,
  outline: () => [],
  own: () => false,
  still: () => false,
  tools: ['select', 'point', 'segment', 'polygon', 'angle', 'erase'],
};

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

  it('places points on stretched paper with and without a grid', () => {
    const point = (grid: boolean) => {
      const { click, state, tools } = setup([], { grid, ppuY: 20 });
      tools.pick('point');
      click([46, 174]);
      return state.elements[0];
    };
    expect(point(true)).toMatchObject({ coords: [1, 1.5] });
    expect(point(false)).toMatchObject({ coords: [1.15, 1.3] });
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

  it("lands off the grid on a shape's figure", () => {
    const { click, state, tools } = setup([], { shape: anyShape });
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

  it("drags a mark on a shape's figure to a tenth of a step, as a click lands", () => {
    const { drag, state } = setup(
      [
        at('A', [1, 1]),
        at('B', [5, 1]),
        { id: 'AB', points: ['A', 'B'], type: 'segment' },
      ],
      { shape: anyShape }
    );
    const [x, y] = px(3, 1);
    drag([x, y], [x + 16.5, y - 10.3]);
    const [a] = state.elements;
    const coords = a.type === 'point' ? a.coords : [0, 0];
    expect(coords[0]).toBeCloseTo(1.4, 9);
    expect(coords[1]).toBeCloseTo(1.25, 9);
  });

  it('anchors the style bar to the selected point of a formula curve', () => {
    const mark: GraphElement = { id: 'f', latex: 'y=x', type: 'expression' };
    const { click, tools, state } = setup([mark]);
    click(px(3, 3));
    expect(tools.chosen()).toEqual(mark);
    expect(tools.markBox(mark)).toMatchObject({ left: 120, top: 280 });
    tools.update({ ...mark, dash: 'dotted', fillRange: [1, 3], weight: 3 });
    expect(state.elements[0]).toMatchObject({
      dash: 'dotted',
      fillRange: [1, 3],
      weight: 3,
    });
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
    click(px(4, 5));
    const end = state.elements[2];
    expect(end).toMatchObject({ type: 'point' });
    const [x, y] = end.type === 'point' ? end.coords : [0, 0];
    expect(Math.hypot(x - 2, y - 2)).toBeCloseTo(3, 3);
    expect((y - 2) / (x - 2)).toBeCloseTo(1.5, 2);
  });

  it("catches the arc's sweep every 15° (P1)", () => {
    const { click, state, tools } = setup([at('A', [2, 2]), at('B', [5, 2])]);
    tools.pick('sector');
    click(px(2, 2));
    click(px(5, 2));
    // 76° round from B, off the grid: caught at 75°.
    const turn = 76 * (Math.PI / 180);
    click(px(2 + 3.3 * Math.cos(turn), 2 + 3.3 * Math.sin(turn)));
    const end = state.elements[2];
    const [x, y] = end.type === 'point' ? end.coords : [0, 0];
    expect(Math.atan2(y - 2, x - 2) / (Math.PI / 180)).toBeCloseTo(75, 2);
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

describe("a shape's marks (Epo 2026-12-06, N1, F1)", () => {
  // A circle of radius 2 round (5, 5), its centre O ready-made and not stored.
  const kept: string[] = [];
  const hold: ShapeHold = {
    fixed: (id) => id === 'O',
    keep: (id) => kept.push(id),
    outline: () => [
      { center: 'O', hidden: true, id: 's-outline', radius: 2, type: 'circle' },
    ],
    own: (id) => id === 'O',
    still: (id) => id === 'O',
    tools: ['select', 'point', 'segment', 'erase'],
  };
  const centre: GraphElement[] = [
    { coords: [5, 5], id: 'O', name: 'O', type: 'point' },
  ];
  const onOutline: GraphElement = {
    coords: [7, 5],
    id: 'A',
    name: 'A',
    rule: { kind: 'on', of: 's-outline', t: 0 },
    type: 'point',
  };

  it('places a point anywhere, catching on the outline near it', () => {
    const { click, state, tools } = setup(centre, { shape: hold });
    tools.pick('point');
    click(px(9, 5));
    expect(state.elements[1]).toMatchObject({ coords: [9, 5], type: 'point' });
    click(px(7.1, 5));
    expect(state.elements[2]).toMatchObject({
      coords: [7, 5],
      rule: { kind: 'on', of: 's-outline', t: 0 },
    });
  });

  it('keeps a ready-made point where it is, and slides one on the outline round it', () => {
    const { drag, state } = setup([...centre, onOutline], { shape: hold });
    drag(px(5, 5), px(6, 6));
    expect(state.writes).toBe(0);
    drag(px(7, 5), px(5, 9));
    expect(state.elements[1]).toMatchObject({
      coords: [5, 7],
      rule: { kind: 'on', of: 's-outline', t: 90 },
    });
  });

  it("takes only a stored ready-made point's name on Delete, and leaves one not stored", () => {
    const stored: ShapeHold = { ...hold, fixed: () => false };
    const { click, state, tools } = setup(centre, { shape: stored });
    click(px(5, 5));
    expect(tools.deleteSelected()).toBe(true);
    expect(state.elements[0]).toEqual({
      coords: [5, 5],
      id: 'O',
      type: 'point',
    });
    expect(setup(centre, { shape: hold }).tools.deletable('O')).toBe(false);
  });

  it('stores a ready-made point a Point press lands on, adding none over it', () => {
    kept.length = 0;
    const { click, state, tools } = setup(centre, { shape: hold });
    tools.pick('point');
    click(px(5, 5));
    expect(kept).toEqual(['O']);
    expect(state.writes).toBe(0);
  });

  it('joins the point a press lands on, rather than doubling it', () => {
    const { click, state, tools } = setup([...centre, onOutline], {
      shape: hold,
    });
    tools.pick('segment');
    click(px(7.2, 5));
    click(px(2, 2));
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

  it("nudges a shape's corner as one step though each press refits its frame", () => {
    const { state, tools } = setup(
      [{ coords: [5, 5], id: 'r-1', type: 'point' }],
      { shape: anyShape }
    );
    tools.select('r-1');
    tools.nudge(40, 0);
    // The board refits the polygon round its corners: the frame moves.
    state.elements = [{ coords: [5.5, 5], id: 'r-1', type: 'point' }];
    expect(tools.nudge(40, 0)).toBe(true);
    expect(state.elements[0]).toMatchObject({ coords: [6.5, 5] });
    expect(state.joins).toEqual([false, true]);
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

  it('boxes what it touches on empty paper, and Delete takes them', () => {
    const { drag, state, tools } = setup(named);
    drag(px(0.5, 0.5), px(5.5, 1.5));
    expect(['A', 'B', 'AB'].every((id) => tools.selected(id))).toBe(true);
    expect(tools.selected('line')).toBe(false);
    expect(tools.deleteSelected()).toBe(true);
    expect(state.elements.map(({ id }) => id)).toEqual(['line']);
  });

  it('takes only the name of a point something else is built on (Epo 2026-12-07)', () => {
    const { click, state, tools } = setup(named);
    click(px(1, 1));
    expect(tools.deleteSelected()).toBe(true);
    expect(state.elements.map(({ id }) => id)).toEqual([
      'A',
      'B',
      'AB',
      'line',
    ]);
    expect(state.elements[0]).toEqual({
      coords: [1, 1],
      id: 'A',
      type: 'point',
    });
    expect(tools.selected('A')).toBe(true);
    expect(tools.deletable('A')).toBe(false);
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

describe('precise drawing (Epo 2026-12-06, P1–P7)', () => {
  const A: GraphElement = { coords: [1, 1], id: 'A', name: 'A', type: 'point' };
  const B: GraphElement = { coords: [5, 1], id: 'B', name: 'B', type: 'point' };
  const AB: GraphElement = { id: 'AB', points: ['A', 'B'], type: 'segment' };

  it('places the next point at a typed angle with Enter, over a side in reach', () => {
    const C: GraphElement = {
      coords: [1, 5],
      id: 'C',
      name: 'C',
      type: 'point',
    };
    const D: GraphElement = {
      coords: [9, 5],
      id: 'D',
      name: 'D',
      type: 'point',
    };
    const CD: GraphElement = { id: 'CD', points: ['C', 'D'], type: 'segment' };
    const { click, send, state, tools } = setup([A, C, D, CD]);
    tools.pick('segment');
    click(px(1, 1));
    send('pointermove', px(4, 5.05), { buttons: 0 });
    expect(tools.typeAngle('3')).toBe(true);
    tools.typeAngle('0');
    tools.typeAngle('Enter');
    const end = state.elements[4];
    expect(end).toMatchObject({ type: 'point' });
    expect(end.type === 'point' && end.rule).toBeFalsy();
    const [x, y] = end.type === 'point' ? end.coords : [0, 0];
    expect(Math.atan2(y - 1, x - 1) / (Math.PI / 180)).toBeCloseTo(30, 2);
    expect(state.elements[5]).toMatchObject({ type: 'segment' });
  });

  it('lands on a grid point in reach rather than lining up or a 45° step', () => {
    const below: GraphElement = {
      coords: [4, 0],
      id: 'P',
      name: 'P',
      type: 'point',
    };
    const placed = setup([below]);
    placed.tools.pick('point');
    const [x, y] = px(4, 3);
    placed.click([x + 2, y + 3]);
    expect(placed.state.elements[1]).toMatchObject({ coords: [4, 3] });
    const drawn = setup([A]);
    drawn.tools.pick('segment');
    drawn.click(px(1, 1));
    const [ex, ey] = px(4, 4);
    drawn.click([ex + 3, ey + 2]);
    expect(drawn.state.elements[1]).toMatchObject({ coords: [4, 4] });
  });

  it('builds an isosceles triangle in three clicks, its equal sides ticked', () => {
    const { click, state, tools } = setup([]);
    tools.pick('polygon');
    click(px(1, 1));
    click(px(5, 1));
    // 4.03 out from B at 107°: as long as AB.
    const turn = 107 * (Math.PI / 180);
    click(px(5 + 4.03 * Math.cos(turn), 1 + 4.03 * Math.sin(turn)));
    click(px(1, 1));
    const ids = Object.fromEntries(
      state.elements.flatMap((mark) =>
        mark.type === 'point' ? [[mark.name, mark.id]] : []
      )
    );
    expect(state.elements.find((mark) => mark.id === ids.C)).toMatchObject({
      rule: { from: ids.B, kind: 'equal', of: [ids.A, ids.B] },
    });
    expect(
      state.elements.flatMap((mark) =>
        mark.type === 'segment' ? [[mark.points, mark.ticks]] : []
      )
    ).toEqual([
      [[ids.A, ids.B], 1],
      [[ids.B, ids.C], 1],
    ]);
    expect(state.writes).toBe(1);
  });

  it('marks an angle caught equal to another once, with the matching arcs', () => {
    const at = (deg: number): Vec => [
      1 + 2 * Math.cos(deg * (Math.PI / 180)),
      1 + 2 * Math.sin(deg * (Math.PI / 180)),
    ];
    const { click, state, tools } = setup([
      { coords: [1, 1], id: 'O', name: 'O', type: 'point' },
      { coords: [3, 1], id: 'X', name: 'X', type: 'point' },
      { coords: at(40), id: 'Y', name: 'Y', type: 'point' },
      { id: 'm', points: ['X', 'O', 'Y'], type: 'angle' },
      { coords: [5, 6], id: 'P', name: 'P', type: 'point' },
      { coords: [8, 6], id: 'V', name: 'V', type: 'point' },
    ]);
    tools.pick('angle');
    click(px(5, 6));
    click(px(8, 6));
    // 40° round from VP.
    const turn = 140 * (Math.PI / 180);
    click(px(8 + 2.03 * Math.cos(turn), 6 + 2.03 * Math.sin(turn)));
    const angles = state.elements.filter((mark) => mark.type === 'angle');
    expect(angles).toHaveLength(2);
    expect(angles).toMatchObject([
      { arcs: 2, id: 'm' },
      { arcs: 2, measure: true, points: ['P', 'V', expect.any(String)] },
    ]);
  });

  it('ticks a side drawn as long as another, and keeps it so', () => {
    const C: GraphElement = {
      coords: [1, 5],
      id: 'C',
      name: 'C',
      type: 'point',
    };
    const { click, state, tools } = setup([A, B, AB, C]);
    tools.pick('segment');
    click(px(1, 5));
    // 4.05 out at 40°, no grid point or 15° step in a guide's reach.
    const turn = 40 * (Math.PI / 180);
    click(px(1 + 4.05 * Math.cos(turn), 5 + 4.05 * Math.sin(turn)));
    const end = state.elements.find(
      (mark) => mark.type === 'point' && mark.rule?.kind === 'equal'
    );
    expect(end).toBeDefined();
    const sides = state.elements.filter((mark) => mark.type === 'segment');
    expect(sides.map((side) => side.type === 'segment' && side.ticks)).toEqual([
      1, 1,
    ]);
  });

  it('catches a dragged point on nothing that stands on it through a rule', () => {
    // Q stands on PX: P dropped on QY would chase itself.
    const { drag, state } = setup([
      { coords: [0, 0], id: 'P', name: 'P', type: 'point' },
      { coords: [4, 0], id: 'X', name: 'X', type: 'point' },
      { coords: [0, 4], id: 'Y', name: 'Y', type: 'point' },
      { id: 'PX', points: ['P', 'X'], type: 'segment' },
      {
        coords: [3, 0],
        id: 'Q',
        name: 'Q',
        rule: { kind: 'on', of: 'PX', t: 0.75 },
        type: 'point',
      },
      { id: 'QY', points: ['Q', 'Y'], type: 'segment' },
    ]);
    drag(px(0, 0), px(1.4, 2.13));
    const P = state.elements[0];
    expect(P).toMatchObject({ coords: [1.5, 2] });
    expect(P.type === 'point' && P.rule).toBeFalsy();
  });

  it('catches a dragged point on a side', () => {
    const P: GraphElement = {
      coords: [3, 4],
      id: 'P',
      name: 'P',
      type: 'point',
    };
    const { drag, state } = setup([A, B, AB, P]);
    drag(px(3, 4), px(4, 1.1));
    expect(state.elements[3]).toMatchObject({
      coords: [4, 1],
      rule: { kind: 'on', of: 'AB', t: 0.75 },
    });
  });

  it('nudges what is selected a pixel at a time, a point on a side along it', () => {
    const M: GraphElement = {
      coords: [3, 1],
      id: 'M',
      name: 'M',
      rule: { kind: 'on', of: 'AB', t: 0.5 },
      type: 'point',
    };
    const { click, state, tools } = setup([A, B, AB, M]);
    click(px(3, 1));
    expect(tools.selected('M')).toBe(true);
    expect(tools.nudge(4, 4)).toBe(true);
    expect(state.elements[3]).toMatchObject({
      coords: [3.1, 1],
      rule: { kind: 'on', of: 'AB', t: 0.525 },
    });
  });

  it('nudges a point on a side along with the side, a run of presses one step', () => {
    const start: GraphElement[] = [
      { coords: [0, 1], id: 'A', name: 'A', type: 'point' },
      { coords: [8, 1], id: 'B', name: 'B', type: 'point' },
      AB,
      {
        coords: [4, 1],
        id: 'M',
        name: 'M',
        rule: { kind: 'on', of: 'AB', t: 0.5 },
        type: 'point',
      },
    ];
    const { state, tools } = setup(start);
    for (const id of ['A', 'B', 'AB', 'M']) tools.select(id, true);
    for (let i = 0; i < 5; i++) tools.nudge(40, 0);
    expect(state.elements[3]).toMatchObject({
      coords: [9, 1],
      rule: { kind: 'on', of: 'AB', t: 0.5 },
    });
    expect(state.joins).toEqual([false, true, true, true, true]);
    // Undone, the next press starts a step of its own.
    state.elements = start;
    tools.nudge(40, 0);
    expect(state.joins.at(-1)).toBe(false);
  });

  it('starts a new step on a press after an edit elsewhere', () => {
    const C: GraphElement = {
      coords: [3, 3],
      id: 'C',
      name: 'C',
      type: 'point',
    };
    const { state, tools } = setup([A, B, C]);
    tools.select('A');
    tools.nudge(40, 0);
    tools.nudge(40, 0);
    // A row deleted in the list, the run's points untouched.
    state.elements = state.elements.filter(({ id }) => id !== 'C');
    tools.nudge(40, 0);
    expect(state.joins).toEqual([false, true, false]);
  });

  it('keeps a crossing point on its own crossing as a group drag moves', () => {
    const at = (id: string, coords: Vec): GraphElement => ({
      coords,
      id,
      name: id,
      type: 'point',
    });
    const { drag, state, tools } = setup([
      at('O', [5, 5]),
      at('L', [1, 5]),
      at('R', [9, 5]),
      { id: 's', points: ['L', 'R'], type: 'segment' },
      { center: 'O', id: 'c', radius: 2, type: 'circle' },
      {
        coords: [7, 5],
        id: 'X',
        name: 'X',
        rule: { kind: 'cross', of: ['s', 'c'] },
        type: 'point',
      },
      at('F', [8, 8]),
    ]);
    tools.select('X', true);
    tools.select('F', true);
    drag(px(8, 8), px(4, 8));
    expect(state.elements[5]).toMatchObject({ coords: [7, 5] });
    expect(state.elements[6]).toMatchObject({ coords: [4, 8] });
  });
});

describe('Shapes on a side (Epo 2026-12-06, K1)', () => {
  it('builds the picked polygon from a press on one corner to the release on the next', () => {
    const { drag, state, tools } = setup([]);
    tools.pickShape({ kind: 'regular', sides: 4 });
    drag(px(2, 6), px(4, 6));
    const polygon = state.elements.find((mark) => mark.type === 'polygon');
    expect(polygon).toMatchObject({ type: 'polygon' });
    const corners = state.elements.flatMap((mark) =>
      mark.type === 'point' ? [mark.coords] : []
    );
    expect(corners).toEqual([
      [2, 6],
      [4, 6],
      [4, 4],
      [2, 4],
    ]);
    expect(state.writes).toBe(1);
  });

  it("gives a polygon's new corners on a shape's figure no dots, a point it reuses keeping its own (Epo 2026-12-07)", () => {
    const { click, state, tools } = setup([at('A', [1, 1])], {
      shape: anyShape,
    });
    tools.pick('polygon');
    for (const corner of [px(1, 1), px(4, 1), px(4, 3)]) click(corner);
    tools.escape();
    expect(
      state.elements.flatMap((mark) =>
        mark.type === 'point' ? [[mark.name, Boolean(mark.dotless)]] : []
      )
    ).toEqual([
      ['A', false],
      ['B', true],
      ['C', true],
    ]);
  });

  it('takes a click for each corner too', () => {
    const { click, state, tools } = setup([]);
    tools.pickShape({ kind: 'triangle', sides: 5 });
    click(px(2, 6));
    expect(state.writes).toBe(0);
    click(px(4, 6));
    expect(state.elements.filter((mark) => mark.type === 'point')).toHaveLength(
      3
    );
  });
});

it('adds a construction as one author step and keeps its helper dotless', () => {
  const points: GraphElement[] = [
    { coords: [0, 0], id: 'A', type: 'point' },
    { coords: [4, 0], id: 'B', type: 'point' },
    { coords: [1, 2], id: 'P', type: 'point' },
  ];
  const { tools, state } = setup(points);
  const of: [string, string] = ['A', 'B'];
  expect(tools.construct({ from: 'P', kind: 'parallel', of })).toBe(true);
  const helper = state.elements[3];
  expect(helper).toMatchObject({
    coords: [5, 2],
    dotless: true,
    rule: { from: 'P', kind: 'parallel', of },
  });
  expect(state.elements[4]).toMatchObject({
    points: ['P', helper.id],
    type: 'line',
  });
  expect(state.writes).toBe(1);
  expect(tools.construct({ from: 'P', kind: 'foot', of })).toBe(true);
  expect(state.elements[5]).toMatchObject({ coords: [1, 0] });
  expect(state.elements[6]).toMatchObject({
    points: ['P', state.elements[5].id],
    type: 'segment',
  });
  expect(tools.construct({ kind: 'divide', of, ratio: [1, 3] })).toBe(true);
  expect(state.elements).toHaveLength(8);
  expect(
    setup(points, { measures: false }).tools.construct({
      kind: 'divide',
      of,
      ratio: [1, 3],
    })
  ).toBe(false);
});

it('rejects the entire shape edit if a perpendicular foot would be clipped', () => {
  const initial = (x: number): GraphElement[] => [
    { coords: [0, 0], id: 'A', type: 'point' },
    { coords: [4, 4], id: 'B', type: 'point' },
    { coords: [x, 0], id: 'P', type: 'point' },
  ];
  const shape: ShapeHold = { ...anyShape, reach: () => [400, 20] };
  const rule = {
    from: 'P',
    kind: 'foot' as const,
    of: ['A', 'B'] as [string, string],
  };
  const outside = setup(initial(90), { shape });
  expect(outside.tools.canConstruct(rule)).toBe(false);
  expect(outside.tools.construct(rule)).toBe(false);
  expect(outside.state.writes).toBe(0);
  const { state, tools } = setup(initial(40), { shape });
  expect(tools.construct(rule)).toBe(true);
  expect(state.elements[3]).toMatchObject({ coords: [20, 20] });
  tools.select('P');
  tools.nudge(40, 0);
  expect(state.writes).toBe(1);
  expect(state.elements[2]).toMatchObject({ coords: [40, 0] });
  tools.nudge(-40, 0);
  expect(state.elements[3]).toMatchObject({ coords: [19.5, 19.5] });
  // P=(65,-30) would project inside the frame until storage clamps it to
  // (65,-20), moving the foot from (17.5,17.5) to (22.5,22.5).
  const points = initial(40);
  points[2] = { coords: [40, -10], id: 'P', type: 'point' };
  const clipped = setup(points, { shape });
  expect(clipped.tools.construct(rule)).toBe(true);
  clipped.tools.select('P');
  clipped.tools.nudge(25 * 40, 20 * 40);
  expect(clipped.state.writes).toBe(1);
  expect(clipped.state.elements[2]).toMatchObject({ coords: [40, -10] });
  expect(setup(initial(90)).tools.construct(rule)).toBe(true);
});
