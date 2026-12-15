/* The drawing tools every graph editor has (Epo 2026-11-16, "the question graph
 * editor and the plane editor gain each other's tools"): the canvas plane's
 * Select, Point, Line, Vector, Curve, Ellipse, Label, Formula and Erase, and the
 * geometry tools (Epo 2026-12-05): Segment, Polygon, Circle, Arc, Sector and
 * Angle, which land on points and join them by id (S1); with their
 * hit-testing, handles, selection and what they draw over the graph. The
 * canvas plane's editor and the question graph editor each host them: the host
 * draws the graph, holds the elements and writes each finished change. */
import * as limits from '@/api/limits.generated';
import { m } from '@/i18n';
import { sameJson } from '@/lib/sameJson';
import { type Caught, catchAt, type Guide } from './catching';
import { DOT_RADIUS, POLAR_SPOKE, strokeElement, textBox } from './draw';
import {
  type Bend,
  bent,
  bezier,
  circleAt,
  curveSegments,
  distanceTo,
  handlesOf,
  heldOnArcs,
  isLoop,
  moved,
  movedGroup,
  namedPoints,
  onCircle,
  pairOf,
  pointsById,
  pointsOf,
  pulledHandle,
  samePoint,
  snapTo,
  textBoxOf,
  tidy,
  toggledCorner,
  touches,
  whole,
  withDependents,
} from './marks';
import { degreesText } from './measure';
import {
  type ConstructionRule,
  FORMULA_SIZE,
  type GraphElement,
  LABEL_SIZE,
  type Vec,
} from './model';
import {
  CORNER_CURSOR,
  draggedSize,
  drawChip,
  drawNameChip,
  drawTagChip,
  drawTextFrame,
  frameCornerAt,
} from './overlay';
import {
  movable,
  newConstructionPoint,
  outsideReach,
  ruleRefs,
  settle,
  slid,
} from './rules';
import { cornersOnSide, type ShapePick } from './shapeKinds';
import {
  axisNumber,
  minorStep,
  tickStep,
  toPlane,
  toScreen,
  type View,
} from './view';

export type Tool =
  | 'select'
  | 'point'
  | 'segment'
  | 'line'
  | 'vector'
  | 'polygon'
  | 'shape'
  | 'circle'
  | 'arc'
  | 'sector'
  | 'ellipse'
  | 'angle'
  | 'curve'
  | 'label'
  | 'formula'
  | 'erase';

/** The tools sharing one button in the row (Epo 2026-12-05, C1). */
export type ToolGroup = 'segment' | 'circle' | 'text';

/** In the row's order, with their keys, shown in their tooltips (Epo
 * 2026-11-08), and the group whose button they sit behind. */
export const TOOLS: {
  group?: ToolGroup;
  icon: string;
  id: Tool;
  key: string;
  label: () => string;
}[] = [
  { icon: 'select', id: 'select', key: 'V', label: m.drawing_board_select },
  { icon: 'point', id: 'point', key: 'P', label: m.drawing_board_point },
  {
    group: 'segment',
    icon: 'segment',
    id: 'segment',
    key: 'S',
    label: m.drawing_board_segment,
  },
  {
    group: 'segment',
    icon: 'line',
    id: 'line',
    key: 'L',
    label: m.drawing_board_line_through_points,
  },
  {
    group: 'segment',
    icon: 'vector',
    id: 'vector',
    key: 'A',
    label: m.drawing_board_vector,
  },
  { icon: 'polygon', id: 'polygon', key: 'G', label: m.drawing_board_polygon },
  {
    group: 'circle',
    icon: 'circle',
    id: 'circle',
    key: 'R',
    label: m.drawing_board_circle,
  },
  {
    group: 'circle',
    icon: 'arc',
    id: 'arc',
    key: 'U',
    label: m.drawing_board_arc,
  },
  {
    group: 'circle',
    icon: 'sector',
    id: 'sector',
    key: 'W',
    label: m.drawing_board_sector,
  },
  {
    group: 'circle',
    icon: 'ellipse',
    id: 'ellipse',
    key: 'O',
    label: m.drawing_board_ellipse,
  },
  { icon: 'angle', id: 'angle', key: 'N', label: m.drawing_board_angle },
  { icon: 'curve', id: 'curve', key: 'C', label: m.drawing_board_curve },
  {
    group: 'text',
    icon: 'label',
    id: 'label',
    key: 'T',
    label: m.drawing_board_plane_label,
  },
  {
    group: 'text',
    icon: 'formula',
    id: 'formula',
    key: 'F',
    label: m.drawing_board_plane_formula,
  },
  { icon: 'erase', id: 'erase', key: 'E', label: m.drawing_board_erase_mark },
];

/** A key that types an angle's size (P1). */
const ANGLE_KEY = /^[0-9.]$/;

/** The points each geometry tool takes; a polygon takes them until it closes
 * on its first. */
const CONSTRUCTS: Partial<Record<Tool, number>> = {
  angle: 3,
  arc: 3,
  circle: 2,
  polygon: Number.POSITIVE_INFINITY,
  sector: 3,
  segment: 2,
  // A Shapes polygon stands on a side, from corner to corner (K1).
  shape: 2,
};
type Point = Extract<GraphElement, { type: 'point' }>;
/** The kinds a bar over the selection sets (D1). */
const BARRED = new Set<GraphElement['type']>([
  'angle',
  'arc',
  'circle',
  'curve',
  'ellipse',
  'expression',
  'line',
  'polyline',
  'point',
  'polygon',
  'sector',
  'segment',
]);
type Polygon = Extract<GraphElement, { type: 'polygon' }>;
/** What the geometry tools build. */
type Built = Extract<
  GraphElement,
  { type: 'angle' | 'arc' | 'circle' | 'polygon' | 'sector' | 'segment' }
>;

/** What moves with `ids`: what is built on them, and the points standing on
 * any of that by a rule, again until no more join. A dragged point catches on
 * none of it, which would chase itself (Q on PX, P dropped on QY). */
function movingWith(
  elements: readonly GraphElement[],
  ids: Iterable<string>
): Set<string> {
  const out = new Set(ids);
  for (let grew = true; grew; ) {
    grew = false;
    for (const element of elements) {
      if (out.has(element.id)) continue;
      const on = [
        ...namedPoints(element),
        ...(element.type === 'point' && element.rule
          ? ruleRefs(element.rule)
          : []),
      ];
      if (on.some((id) => out.has(id))) {
        out.add(element.id);
        grew = true;
      }
    }
  }
  return out;
}

export function feetFit(after: GraphElement[], reach: Vec) {
  // Clamping a source (even indirectly) also invalidates the projection.
  if (after.some((m) => m.type === 'point' && m.rule?.kind === 'foot')) {
    const clipped = after
      .filter((m) => m.type === 'point' && outsideReach(m.coords, reach))
      .map((m) => m.id);
    if (clipped.length) {
      const affected = movingWith(after, clipped);
      if (
        after.some(
          (m) =>
            m.type === 'point' && m.rule?.kind === 'foot' && affected.has(m.id)
        )
      )
        return false;
    }
  }
  return true;
}

/** Whether a pixel is inside a closed path of pixels. */
function inside([x, y]: Vec, path: Vec[]) {
  let within = false;
  for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
    const [[xi, yi], [xj, yj]] = [path[i], path[j]];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)
      within = !within;
  }
  return within;
}

/** The tools a board offers: upright ellipses belong to x and y, not to rings
 * and spokes; a shape's marks (N1) only its own, in one flat row. */
export const toolsFor = (polar: boolean, only?: readonly Tool[] | null) =>
  only
    ? TOOLS.filter(({ id }) => only.includes(id))
    : TOOLS.filter(({ id }) => !(polar && id === 'ellipse'));

/** A canvas shape's figure (Epo 2026-12-06, N1 and F1): points go anywhere,
 * the shape's outline catches them as a side or circle does, and it offers
 * its own tools. */
export type ShapeHold = {
  /** Whether a point is the shape's own: a ready-made centre or corner not
   * stored, which the eraser leaves and Delete does not change (its name is
   * only the editor's: the board draws none). */
  fixed(id: string): boolean;
  /** Stores a ready-made point as it is, so the board draws it. */
  keep(id: string): void;
  /** Whether a point is a ready-made centre or corner, stored or not: Delete
   * leaves the point, taking a stored one's name. */
  own(id: string): boolean;
  /** The shape's outline as hidden elements on its ready-made points, which
   * points catch on and stand on (`on` it). */
  outline(): GraphElement[];
  /** How far from the origin a shape can store a mark on each axis. */
  reach?(): Vec;
  /** Whether a point stays where it is however it is dragged: a circle's
   * centre (a corner drags, F1). */
  still(id: string): boolean;
  tools: readonly Tool[];
};

/** An element's icon (`TOOL_ICONS`) in a row: the tool that makes it, or its
 * construction. */
export const kindOf = (element: GraphElement) =>
  element.type === 'polyline'
    ? element.arrow
      ? 'vector'
      : 'line'
    : element.type === 'expression'
      ? 'function'
      : element.type === 'text'
        ? 'label'
        : element.type === 'line'
          ? 'through'
          : element.type;

/** The name the Point tool gives a point (Epo 2026-11-17), so a row such as
 * `segment(A, B)` can use it: the first of A … Z, then A_1 … Z_1, A_2 …, that
 * no point in the graph has. */
export function freePointName(elements: readonly GraphElement[]) {
  const taken = new Set(
    elements.map((element) =>
      element.type === 'point' ? element.name : undefined
    )
  );
  for (let round = 0; ; round++)
    for (let letter = 0; letter < 26; letter++) {
      const name = `${String.fromCharCode(65 + letter)}${round ? `_${round}` : ''}`;
      if (!taken.has(name)) return name;
    }
}

/** The maths symbols under a label being typed. */
export const SYMBOLS = [
  '²',
  '³',
  '√',
  'π',
  'θ',
  '±',
  '≤',
  '≥',
  '≠',
  '∞',
  '→',
  '°',
];
/** Superscripts read better with something under them on the button. */
export const symbolLabel = (symbol: string) =>
  '²³'.includes(symbol) ? `x${symbol}` : symbol;

/** How wide the eraser is on the board and in an open card: BlockSuite's trail, and the
 * ring the pointer shows (Epo 2026-11-09). */
export const ERASER_SIZE = 16;

/** The pixels along a drag from one point to the next, a few apart, so a fast swipe
 * misses nothing between its pointer events. */
export function alongDrag(from: Vec, to: Vec): Vec[] {
  const steps = Math.max(
    1,
    Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1]) / (ERASER_SIZE / 2))
  );
  return Array.from({ length: steps }, (_, i) => {
    const t = (i + 1) / steps;
    return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t];
  });
}

/** How near a line, curve or ellipse a press with Select picks it. */
const PIXELS_TO_SELECT = 12;
const PIXELS_TO_LABEL = 24;
/** How near a point's dot a press picks it up, and how far it goes before it's a drag
 * rather than a tap. */
const PIXELS_TO_GRAB = 11;
export const PIXELS_TO_DRAG = 4;
const BLUE = '#1e96eb';
const HALO = 'rgba(30, 150, 235, 0.18)';
/** A picked-up point's ring, filled solid over the see-through paper. */
const RING_FILL = { dark: '#252525', light: '#fff' };
const TEXT_SIZES: [number, number] = [
  limits.QUESTION_GRAPH_TEXT_SIZE_MIN,
  limits.QUESTION_GRAPH_TEXT_SIZE_MAX,
];

type Curve = Extract<GraphElement, { type: 'curve' }>;
export type Formula = Extract<GraphElement, { type: 'formula' }>;
type Label = Extract<GraphElement, { type: 'text' }>;

/** BlockSuite's eraser trail, which the host brings. */
export type Trail = {
  add(at: Vec): void;
  draw(ctx: CanvasRenderingContext2D): void;
  end(): void;
  start(at: Vec): void;
};

/** A label being typed on the graph, at its point; `id` when it's an old one. */
export type LabelTyping = { at: Vec; id?: string; size?: number; text: string };

export type ToolHost = {
  canvas: HTMLCanvasElement;
  /** What the overlay draws with, and measures text with. */
  ctx: CanvasRenderingContext2D;
  /** The elements as drawn now; the same array until they change. */
  elements(): GraphElement[];
  /** One finished change: every element the graph holds after it; with
   * `join` it joins the step before where the graph keeps steps (a run of
   * arrow presses, P7). */
  write(next: GraphElement[], join?: boolean): void;
  /** The camera, in the frame's pixels. */
  view(): View;
  /** The frame's size in pixels; it starts at the canvas's top left. */
  size(): { h: number; w: number };
  /** A pointer event's place in the frame's pixels. */
  local(event: MouseEvent): Vec;
  polar(): boolean;
  /** Whether the grid is drawn: its points win over the guides near them. */
  grid(): boolean;
  /** Whether sizes and lengths may be measured: not on a student's answer,
   * where they would answer the question (Epo 2026-12-05, L1). */
  measures(): boolean;
  /** A canvas shape's marks (N1); absent everywhere else. */
  shape?(): ShapeHold | null;
  /** Whether the graph holds all it can; `refused` hears a new one turned away. */
  full(): boolean;
  refused(): void;
  /** Draws again on the next frame. */
  redraw(): void;
  /** The tool, the selection, the open mark or the label being typed changed. */
  changed(): void;
  /** Opens a formula for typing at `at`: `near`'s, or a new one; `done` gets its
   * LaTeX, empty to take it away. */
  formula(near: Formula | null, at: Vec, done: (latex: string) => void): void;
  /** The label field's text while one is typed. */
  labelText(): string | null;
  dark(): boolean;
  /** The selection frame's colour. */
  accent(): string;
  trail: Trail;
};

export type GraphTools = ReturnType<typeof graphTools>;

/** The tools over one graph canvas. `attach` listens on the canvas; the host's
 * gestures (wheel, pinch, middle button) take the rest. */
export function graphTools(host: ToolHost) {
  const { canvas, ctx } = host;
  let tool: Tool = 'select';
  /** The line or curve still taking clicks. Undo simply shortens it. */
  let openId: string | null = null;
  let typing: LabelTyping | null = null;
  /** Where the pointer is, in pixels, while it means something. */
  let pointer: Vec | null = null;
  /** Under the mouse: a point to pick up (with any tool but Erase), or with Select a
   * whole mark (`index` null). */
  let hover: { id: string; index: number | null } | null = null;
  /** What Select clicked, boxed or dragged, as the board's Select does: Shift adds or
   * takes away, Delete removes them all (Epo 2026-11-09). */
  let selected = new Set<string>();
  // A function or implicit curve has no control points to anchor the bar.
  let curvePick: { id: string; at: Vec } | null = null;
  /** The selection box being dragged out on empty paper, in pixels. */
  let boxing: { adding: boolean; from: Vec; to: Vec } | null = null;
  /** What the eraser has passed over while pressed; gone in one step when it lifts. */
  let erasing: Set<string> | null = null;
  /** The line, curve or ellipse under the mouse, whose points show (Epo 2026-11-08). */
  let near: string | null = null;
  /** A new circle being sized: pressed at its middle, its radius from the drag. */
  let sizing: { centre: Vec; r: number | null; start: Vec } | null = null;
  /** The press on a mark: a tap does the tool's job, a drag moves it. Until it lifts
   * the moved copies (`preview`, the mark or every selected one with it) are only
   * drawn, so the drag is one write. */
  let grab: {
    id: string;
    index: number | null;
    preview: GraphElement[] | null;
    start: Vec;
    /** A picked point's handle being pulled: in (0) or out (1). */
    handle?: 0 | 1;
    /** The selected curve's stroke being pulled. */
    bend?: Bend;
    /** The picked label's or formula's frame corner being pulled, clockwise from
     * the top left. */
    corner?: number;
  } | null = null;
  /** The curve point whose handles show, picked with Select (Epo 2026-11-13, K1). */
  let editing: { id: string; index: number } | null = null;
  /** Where a press would bend the selected curve, under the mouse, in pixels. */
  let bendHover: Vec | null = null;
  /** The row under the pointer in the host's list, its element lit. */
  let hot: string | null = null;
  /** The points a geometry tool has so far (S1): existing points by id, and
   * new named ones, written with what is built on them once it is whole, so
   * it is one step. */
  let building: { fresh: Point[]; ids: string[] } | null = null;
  /** A number typed for the next point's angle (Epo 2026-12-06, P1). */
  let typedAngle: string | null = null;
  /** What the Shapes tool builds (F1, N1); the panel shows a triangle and
   * eight sides until one is picked, as the mock and the board's panel do. */
  let shapePick: ShapePick = { kind: 'triangle', sides: 8 };
  /** Alt held: the next point catches on nothing (P7). */
  let free = false;
  /** What the point being dragged caught, for the overlay. */
  let dragCaught: Caught | null = null;
  /** The last arrow press's selection and the elements after it: the next
   * press joins its step while both still hold (P7). */
  let nudging: { selected: Set<string>; wrote: GraphElement[] } | null = null;

  const elements = () => host.elements();
  const find = (id: string | undefined) =>
    elements().find((element) => element.id === id);
  let pointsFor: GraphElement[] | null = null;
  let pointMap = new Map<string, Vec>();
  /** Where constructions find their points, read once per change. */
  const points = () => {
    const now = elements();
    if (pointsFor !== now) {
      pointsFor = now;
      pointMap = pointsById(now);
    }
    return pointMap;
  };
  const screen = (at: Vec) => toScreen(host.view(), at);
  const plane = (px: Vec) => toPlane(host.view(), px);
  const minors = (): Vec => {
    const view = host.view();
    return [minorStep(tickStep(view.ppuX)), minorStep(tickStep(view.ppuY))];
  };
  /** To grid points; on a polar plane, to where a ring crosses a spoke. */
  const snapPlane = ([x, y]: Vec): Vec => {
    const [stepX, stepY] = minors();
    if (!host.polar()) return [snapTo(x, stepX), snapTo(y, stepY)];
    const r = snapTo(Math.hypot(x, y), stepX);
    const spoke = (POLAR_SPOKE * Math.PI) / 180;
    const t = snapTo(Math.atan2(y, x), spoke);
    return [r * Math.cos(t), r * Math.sin(t)];
  };
  const shape = () => host.shape?.() ?? null;
  /** Only a visible grid attracts marks. A shape's figure has none. */
  const onGrid = () => !shape() && host.grid();
  const snapped = (px: Vec) => (onGrid() ? snapPlane(plane(px)) : loose(px));
  /** Off the grid, as a label or formula is placed: to a tenth of its small step,
   * so no float dust is stored or shown in a row. */
  const loose = (px: Vec): Vec => tenths(plane(px));
  const tenths = ([x, y]: Vec): Vec => {
    const [stepX, stepY] = minors();
    return [snapTo(x, stepX / 10), snapTo(y, stepY / 10)];
  };
  const numberText = ([x, y]: Vec) => {
    const [stepX, stepY] = minors();
    return `(${axisNumber(x, stepX) || 0}, ${axisNumber(y, stepY) || 0})`;
  };

  /** The point whose dot is under a pixel. */
  const pointAt = (px: Vec) => {
    let best: { id: string; index: number } | null = null;
    let reach = PIXELS_TO_GRAB;
    for (const element of elements()) {
      if (
        element.hidden ||
        element.type === 'text' ||
        element.type === 'formula'
      )
        continue;
      for (const [index, point] of pointsOf(element).entries()) {
        const [x, y] = screen(point);
        const distance = Math.hypot(x - px[0], y - px[1]);
        if (distance <= reach) {
          reach = distance;
          best = { id: element.id, index };
        }
      }
    }
    return best;
  };
  const boxOf = (element: GraphElement) =>
    textBoxOf(element, host.view(), ctx, LABEL_SIZE);
  /** Whether a pixel is on a formula: its laid-out box, or near its point until then. */
  const onFormula = (mark: Formula, px: Vec) => {
    const box = boxOf(mark);
    if (!box) {
      const [x, y] = screen(mark.coords);
      return Math.hypot(px[0] - x, px[1] - y) <= PIXELS_TO_LABEL;
    }
    return (
      px[0] >= box.x - 4 &&
      px[0] <= box.x + box.w + 4 &&
      px[1] >= box.y - 4 &&
      px[1] <= box.y + box.h + 4
    );
  };
  /** Whether a pixel is on a label's text, or near its point. */
  const onLabel = (mark: Label, px: Vec) => {
    const [x, y] = screen(mark.coords);
    const box = boxOf(mark);
    return (
      Math.hypot(px[0] - x, px[1] - y) <= PIXELS_TO_LABEL ||
      (box !== null &&
        px[0] >= box.x - 4 &&
        px[0] <= box.x + box.w + 4 &&
        px[1] >= box.y - 4 &&
        px[1] <= box.y + box.h + 4)
    );
  };
  /** The line, curve, construction, label or formula under a pixel: the
   * nearest, so an angle's arc at a polygon's corner is picked over its sides
   * (Epo 2026-12-05, D1); text under it before any stroke. */
  const markAt = (px: Vec) => {
    let best: GraphElement | undefined;
    let reach = PIXELS_TO_SELECT;
    for (const element of elements()) {
      if (element.hidden || element.type === 'point') continue;
      if (element.type === 'formula' || element.type === 'text') {
        if (
          element.type === 'formula'
            ? onFormula(element, px)
            : onLabel(element, px)
        )
          return element;
        continue;
      }
      const d = distanceTo(
        element,
        px,
        host.view(),
        points(),
        PIXELS_TO_SELECT
      );
      if (d <= reach) {
        reach = d;
        best = element;
      }
    }
    return best;
  };
  const pickable = (px: Vec) => {
    // The geometry tools land on points rather than pick them up.
    if (tool === 'erase' || CONSTRUCTS[tool]) return null;
    const point = pointAt(px);
    // With Select a single point takes its whole mark, so several selected dots move
    // together. A line's or curve's point stays its own, selected or not (Epo
    // 2026-11-13); its stroke drags the whole mark.
    if (point && tool === 'select' && find(point.id)?.type === 'point')
      return { id: point.id, index: null };
    if (point) return point;
    const mark = tool === 'select' ? markAt(px) : undefined;
    return mark ? { id: mark.id, index: null } : null;
  };
  const editingCurve = () => {
    const mark = editing && find(editing.id);
    return mark?.type === 'curve' &&
      editing &&
      editing.index < mark.coords.length
      ? mark
      : null;
  };
  /** The picked point's handle under a pixel. */
  const knobAt = (px: Vec) => {
    const mark = editingCurve();
    if (!mark || !editing || tool !== 'select') return null;
    const point = mark.coords[editing.index];
    const pair = pairOf(handlesOf(mark), editing.index, isLoop(mark.coords));
    for (const side of [0, 1] as const) {
      if (samePoint(pair[side], point)) continue;
      const [x, y] = screen(pair[side]);
      if (Math.hypot(x - px[0], y - px[1]) <= PIXELS_TO_GRAB)
        return { id: mark.id, index: editing.index, side };
    }
    return null;
  };
  /** Where a press on the one selected curve's stroke, away from its points, bends it
   * (Epo 2026-11-13, K2); with the point on the stroke, in pixels. */
  const bendAt = (px: Vec) => {
    if (tool !== 'select' || selected.size !== 1) return null;
    const [id] = selected;
    const mark = find(id);
    // Any mark's point under the press is grabbed rather than the stroke bent.
    if (mark?.type !== 'curve' || pointAt(px)) return null;
    let best: { at: Vec; d: number; piece: number; t: number } | null = null;
    for (const [piece, segment] of curveSegments(mark).entries())
      for (let step = 1; step < 48; step++) {
        const t = step / 48;
        const at = screen(bezier(segment, t));
        const d = Math.hypot(at[0] - px[0], at[1] - px[1]);
        if (d <= PIXELS_TO_SELECT && (!best || d < best.d))
          best = { at, d, piece, t };
      }
    if (!best) return null;
    const bend: Bend = {
      from: plane(px),
      handles: handlesOf(mark),
      piece: best.piece,
      t: best.t,
    };
    return { at: best.at, bend, id };
  };
  /** The one label or formula Select has picked, which wears the frame. */
  const framed = (list: GraphElement[] = elements()) => {
    if (tool !== 'select' || selected.size !== 1) return null;
    const [id] = selected;
    const mark = list.find((each) => each.id === id);
    return (mark?.type === 'text' && typing?.id !== id) ||
      mark?.type === 'formula'
      ? mark
      : null;
  };
  /** The framed text's corner under a pixel. */
  const cornerAt = (px: Vec) => {
    const mark = framed();
    const box = mark && boxOf(mark);
    const corner = box ? frameCornerAt(box, px) : null;
    return mark && corner !== null ? { corner, id: mark.id } : null;
  };

  /** Ruled points put where their rules put them, the shape's outline among
   * what they may stand on (P3); every write goes through it. */
  const settled = (list: GraphElement[]) => {
    const extra = outline();
    const reach = shape()?.reach?.();
    const after = extra.length
      ? settle([...extra, ...list], reach).slice(extra.length)
      : settle(list, reach);
    if (reach && !feetFit(after, reach)) return elements();
    return after;
  };
  const write = (next: GraphElement[]) => {
    nudging = null;
    const result = settled(next);
    if (result !== elements()) host.write(result);
  };
  const add = (mark: GraphElement) => {
    if (host.full()) {
      host.refused();
      return false;
    }
    write([...elements(), mark]);
    return true;
  };
  const replace = (mark: GraphElement) =>
    write(elements().map((old) => (old.id === mark.id ? mark : old)));
  /** Whether a point stays when erased: a shape's own (N1). */
  const fixed = (id: string) => shape()?.fixed(id) ?? false;
  const own = (id: string) => shape()?.own(id) ?? false;
  /** Whether a point stays when Delete takes it (Epo 2026-12-07): a shape's
   * own, or one something not going with it is built on. Delete takes its
   * name instead, so a dot's Delete never takes a shape. */
  const stays = (
    mark: GraphElement,
    list: readonly GraphElement[],
    going: ReadonlySet<string>
  ) =>
    mark.type === 'point' &&
    (own(mark.id) ||
      list.some(
        (element) =>
          !going.has(element.id) && namedPoints(element).includes(mark.id)
      ));
  /** Takes these away, and what is built on them. */
  const remove = (ids: ReadonlySet<string>) => {
    const kept = [...ids].filter((id) => !fixed(id));
    if (!kept.length) return;
    const gone = withDependents(elements(), new Set(kept));
    write(elements().filter(({ id }) => !gone.has(id)));
  };

  const newId = () => crypto.randomUUID();
  const openMark = () => (openId ? find(openId) : undefined);

  /** A point's dot under a pixel: one in the graph, or one a geometry tool has
   * placed and not written yet. */
  const pointUnder = (px: Vec) => {
    let best: Point | null = null;
    let reach = PIXELS_TO_GRAB;
    for (const element of [...elements(), ...(building?.fresh ?? [])]) {
      if (element.type !== 'point' || element.hidden) continue;
      const [x, y] = screen(element.coords);
      const distance = Math.hypot(x - px[0], y - px[1]);
      if (distance <= reach) {
        reach = distance;
        best = element;
      }
    }
    return best;
  };
  /** On a shape (N1), the point already at `coords`: a press past a corner
   * lands on that corner, and joins the point there rather than doubling it. */
  const pointOn = (coords: Vec) =>
    shape()
      ? ([...elements(), ...(building?.fresh ?? [])].find(
          (element): element is Point =>
            element.type === 'point' &&
            !element.hidden &&
            samePoint(element.coords, coords)
        ) ?? null)
      : null;
  const pointById = (id: string | undefined) =>
    (find(id) as Point | undefined) ??
    building?.fresh.find((point) => point.id === id) ??
    null;
  /** What the next point follows (P1): the construction's last point, the
   * polygon's side before it, or the arc's centre and start whose sweep is
   * read; an angle's vertex is read from its first arm. */
  const followed = () => {
    const ids = building?.ids ?? [];
    const coordsOf = (id: string | undefined) => pointById(id)?.coords ?? null;
    if ((tool === 'arc' || tool === 'sector') && ids.length === 2) {
      const [centre, start] = ids.map(coordsOf);
      return {
        arc: centre && start ? { centre, start } : null,
        before: null,
        from: pointById(ids[0]),
      };
    }
    const reads =
      (tool === 'polygon' && ids.length >= 2) ||
      (tool === 'angle' && ids.length === 2);
    return {
      arc: null,
      before: reads ? pointById(ids.at(-2)) : null,
      from: pointById(ids.at(-1)),
    };
  };
  /** The shape's outline (N1), which catches points as a side or circle. */
  const outline = () => shape()?.outline() ?? [];
  /** The sides of what the tool is building so far, by their ends. */
  const sidesBuilt = () => {
    const ids = building?.ids ?? [];
    return ids.slice(1).map((id, i): [string, string] => [ids[i], id]);
  };
  /** Where a pixel lands and what holds it there (board 11): `exclude` is
   * what moves with a dragged point, which it can't stand on. */
  const catchHere = (
    px: Vec,
    follow: ReturnType<typeof followed> | null,
    exclude: ReadonlySet<string> = new Set()
  ) =>
    catchAt(px, {
      arc: follow?.arc ?? null,
      base: snapped,
      before: follow?.before ?? null,
      elements: [...outline(), ...elements()],
      exclude,
      free,
      fresh: building?.fresh ?? [],
      from: follow?.from ?? null,
      // A shape's figure has no grid (N1); a hidden one draws no points.
      gridStep: onGrid()
        ? Math.min(
            minors()[0] * host.view().ppuX,
            minors()[1] * host.view().ppuY
          )
        : 0,
      sides: follow ? sidesBuilt() : [],
      tenths,
      typed: follow?.from ? typedAngle : null,
      view: host.view(),
    });
  /** Where a geometry tool's click lands (S1, board 11): on the point under
   * it, else what it catches, else the grid or where it was clicked; an
   * arc's or sector's new end on its circle (E1). */
  const landAt = (px: Vec): Caught => {
    const caught = catchHere(px, followed());
    if (caught.point) return caught;
    const coords = arcEnd(caught.coords);
    const there = pointOn(coords);
    if (there)
      return { ...caught, coords: there.coords, point: there, rule: null };
    // Put back on the arc's circle, it no longer stands where it caught.
    return samePoint(coords, caught.coords)
      ? caught
      : { ...caught, coords, rule: null, tag: null };
  };
  /** An arc's or sector's third click puts its new end on the circle round
   * the first point through the second (Epo 2026-12-06, E1). On a shape the
   * outline holds every point instead. */
  const arcEnd = (coords: Vec) => {
    if (
      shape() ||
      !(tool === 'arc' || tool === 'sector') ||
      building?.ids.length !== 2
    )
      return coords;
    const at = new Map([
      ...points(),
      ...building.fresh.map((point) => [point.id, point.coords] as const),
    ]);
    const [centre, start] = building.ids.map((id) => at.get(id));
    return centre && start ? onCircle(centre, start, coords) : coords;
  };
  /** Moved copies with what holds them put right: each arc's end on its
   * circle (E1), each ruled point where its rule puts it (P3–P5). */
  const holdMoved = (changed: GraphElement[]): GraphElement[] => {
    // A shape's still points stay where its outline puts them (N1, F1), a
    // crossing or touching point where its lines put it, from where it was.
    const moving = changed.filter(
      (mark) =>
        !(mark.type === 'point' && (shape()?.still(mark.id) || !movable(mark)))
    );
    const carried = new Map(
      heldOnArcs(elements(), moving).map((mark) => [mark.id, mark])
    );
    const before = elements();
    return settled(before.map((mark) => carried.get(mark.id) ?? mark)).filter(
      (mark, i) => mark !== before[i]
    );
  };
  /** A point dragged to a pixel (board 11): along what it stands on, or
   * catching anew as a placed point does; a crossing or touching point
   * stays. */
  const dragPoint = (point: Point, px: Vec): GraphElement[] => {
    dragCaught = null;
    if (!movable(point)) return [];
    if (point.rule)
      return holdMoved([slid(point, plane(px), [...outline(), ...elements()])]);
    // Not onto what moves with it, which would chase itself.
    const caught = catchHere(
      px,
      null,
      movingWith([...outline(), ...elements()], [point.id])
    );
    dragCaught = caught;
    const lands = caught.point && caught.point.id !== point.id;
    const next: Point = {
      ...point,
      coords: lands && caught.point ? caught.point.coords : caught.coords,
      ...(caught.rule && !lands && { rule: caught.rule }),
    };
    return holdMoved([next]);
  };
  /** The geometry tool's next point: the one landed on, or a new named one
   * holding what it caught. */
  const landing = (px: Vec): Point => {
    const { coords, point, rule } = landAt(px);
    return (
      point ?? {
        coords,
        id: newId(),
        name: freePointName([...elements(), ...(building?.fresh ?? [])]),
        ...(rule && { rule }),
        type: 'point',
      }
    );
  };
  /** Writes several new elements as one step; past the graph's cap none. */
  const addAll = (marks: GraphElement[]) => {
    if (elements().length + marks.length > limits.QUESTION_GRAPH_ELEMENTS_MAX) {
      host.refused();
      return false;
    }
    write([...elements(), ...marks]);
    return true;
  };
  /** What the geometry tool builds on `ids` (`at` holds where they are): a new
   * angle shows its size where sizes may be measured (L1). */
  const constructionOn = (
    ids: string[],
    at: ReadonlyMap<string, Vec>,
    id: string = newId()
  ): Built | null => {
    if (tool === 'segment')
      return { id, points: [ids[0], ids[1]], type: 'segment' };
    if (tool === 'polygon') return { id, points: ids, type: 'polygon' };
    if (tool === 'arc')
      return { center: ids[0], id, points: [ids[1], ids[2]], type: 'arc' };
    if (tool === 'sector')
      return { center: ids[0], id, points: [ids[1], ids[2]], type: 'sector' };
    if (tool === 'angle')
      return {
        id,
        points: [ids[0], ids[1], ids[2]],
        type: 'angle',
        ...(host.measures() && { measure: true }),
      };
    if (tool !== 'circle') return null;
    // Centre, then a point it passes through.
    const [centre, through] = [at.get(ids[0]), at.get(ids[1])];
    const radius =
      centre && through
        ? tidy(Math.hypot(through[0] - centre[0], through[1] - centre[1]))
        : 0;
    return radius > 0 ? { center: ids[0], id, radius, type: 'circle' } : null;
  };
  /** Whether the polygon being built gives its new corners no dots: on a
   * shape's figure, as the shape's own corners come (Epo 2026-12-07). */
  const dotlessCorners = () =>
    Boolean(shape()) && (tool === 'polygon' || tool === 'shape');
  /** Writes the geometry tool's construction with the new points it is built
   * on, as one step. A circle's second click only sizes it, so a new point
   * there is not kept. */
  const build = () => {
    const now = building;
    building = null;
    typedAngle = null;
    if (!now) return;
    const at = new Map([
      ...points(),
      ...now.fresh.map((point) => [point.id, point.coords] as const),
    ]);
    const corners = tool === 'shape' ? shapeCorners(now, at) : [];
    const mark: Built | null =
      tool === 'shape'
        ? {
            id: newId(),
            points: [...now.ids, ...corners.map(({ id }) => id)],
            type: 'polygon',
          }
        : constructionOn(now.ids, at);
    if (!mark) return;
    const used = new Set(namedPoints(mark));
    const fresh = [
      ...now.fresh.filter(({ id }) => used.has(id)),
      ...corners,
    ].map((point) => (dotlessCorners() ? { ...point, dotless: true } : point));
    const next = matched([...elements(), ...fresh, mark], fresh);
    if (next.length > limits.QUESTION_GRAPH_ELEMENTS_MAX) {
      host.refused();
      return;
    }
    write(next);
  };
  /** A Shapes polygon's corners past the two pressed (K1), named on from
   * the next free name. */
  const shapeCorners = (
    now: { fresh: Point[]; ids: string[] },
    at: ReadonlyMap<string, Vec>
  ): Point[] => {
    const [a, b] = now.ids.map((id) => at.get(id));
    if (!(a && b) || samePoint(a, b)) return [];
    const named: GraphElement[] = [...elements(), ...now.fresh];
    return cornersOnSide(shapePick, a, b)
      .slice(2)
      .map(([x, y]) => {
        const point: Point = {
          coords: [tidy(x), tidy(y)],
          id: newId(),
          name: freePointName(named),
          type: 'point',
        };
        named.push(point);
        return point;
      });
  };
  /** Sides and angles caught equal while building (P5) wear matching ticks
   * and arcs: the count the one it equals has, else the first not in use. A
   * polygon's side takes a segment over it to carry its ticks. */
  const matched = (list: GraphElement[], fresh: Point[]): GraphElement[] => {
    let out = list;
    const sideOf = (a: string, b: string) =>
      out.find(
        (mark): mark is Extract<GraphElement, { type: 'segment' }> =>
          mark.type === 'segment' &&
          ((mark.points[0] === a && mark.points[1] === b) ||
            (mark.points[0] === b && mark.points[1] === a))
      );
    const tick = (a: string, b: string, ticks: number) => {
      const side = sideOf(a, b);
      out = side
        ? out.map((mark) => (mark === side ? { ...side, ticks } : mark))
        : [...out, { id: newId(), points: [a, b], ticks, type: 'segment' }];
    };
    for (const { id, rule } of fresh) {
      // The Angle tool draws no sides to tick.
      if (rule?.kind === 'equal' && tool !== 'angle') {
        const used = new Set(
          out.flatMap((mark) =>
            mark.type === 'segment' && mark.ticks ? [mark.ticks] : []
          )
        );
        const ticks =
          sideOf(...rule.of)?.ticks ?? [1, 2, 3].find((n) => !used.has(n)) ?? 1;
        tick(rule.of[0], rule.of[1], ticks);
        tick(rule.from, id, ticks);
      } else if (rule?.kind === 'angle') {
        const like = out.find((mark) => mark.id === rule.of);
        if (like?.type !== 'angle') continue;
        const used = new Set(
          out.flatMap((mark) =>
            mark.type === 'angle' && mark.arcs ? [mark.arcs] : []
          )
        );
        const arcs =
          like.arcs && like.arcs > 1
            ? like.arcs
            : ([2, 3].find((n) => !used.has(n)) ?? 2);
        // The Angle tool's own mark at that corner takes them, rather than
        // a second one over it.
        const own = out.find(
          (mark) =>
            mark.type === 'angle' &&
            mark.points[1] === rule.at &&
            [mark.points[0], mark.points[2]].includes(rule.from) &&
            [mark.points[0], mark.points[2]].includes(id)
        );
        out = out.map((mark) =>
          mark === like || mark === own ? { ...mark, arcs } : mark
        );
        if (!own)
          out.push({
            arcs,
            id: newId(),
            points: [rule.from, rule.at, id],
            type: 'angle',
            ...(host.measures() && { measure: true }),
          });
      }
    }
    return out;
  };
  /** The polygon a pixel is on or inside, for Angle to mark all its corners. */
  const polygonAt = (px: Vec) =>
    elements().find((mark): mark is Polygon => {
      if (mark.type !== 'polygon' || mark.hidden) return false;
      if (
        distanceTo(mark, px, host.view(), points(), PIXELS_TO_SELECT) <=
        PIXELS_TO_SELECT
      )
        return true;
      const corners = mark.points.map((id) => points().get(id));
      return (
        corners.every(Boolean) && inside(px, (corners as Vec[]).map(screen))
      );
    });
  /** Angle on a polygon marks every corner's angle inside it, as GeoGebra and
   * Desmos do; a corner already marked keeps its own. */
  const markCorners = (shape: Polygon) => {
    const at = points();
    const corners = shape.points.map((id) => at.get(id));
    if (!corners.every(Boolean)) return;
    const c = corners as Vec[];
    const n = c.length;
    // Its turning sense: a corner turning against it is reflex inside.
    const area = c.reduce(
      (sum, [x, y], i) => sum + x * c[(i + 1) % n][1] - c[(i + 1) % n][0] * y,
      0
    );
    const marked = elements().flatMap((mark) =>
      mark.type === 'angle' ? [mark.points] : []
    );
    const angles = shape.points.flatMap((vertex, i): GraphElement[] => {
      const [before, after] = [
        shape.points[(i + n - 1) % n],
        shape.points[(i + 1) % n],
      ];
      if (
        marked.some(
          ([a, v, b]) =>
            v === vertex &&
            ((a === before && b === after) || (a === after && b === before))
        )
      )
        return [];
      const [a, v, b] = [c[(i + n - 1) % n], c[i], c[(i + 1) % n]];
      const turn =
        (a[0] - v[0]) * (b[1] - v[1]) - (a[1] - v[1]) * (b[0] - v[0]);
      return [
        {
          id: newId(),
          points: [before, vertex, after],
          type: 'angle',
          ...(turn * area > 0 && { reflex: true }),
          ...(host.measures() && { measure: true }),
        },
      ];
    });
    if (angles.length) addAll(angles);
  };
  /** A geometry tool's click: the point it lands on joins the construction,
   * which is written once it has all its points (a polygon once it closes on
   * its first), and the tool goes back to Select as the others do. */
  const construct = (px: Vec) => {
    keepStanding();
    if (tool === 'angle' && !building && !pointUnder(px)) {
      const shape = polygonAt(px);
      if (shape) {
        markCorners(shape);
        finish();
        return;
      }
    }
    const point = landing(px);
    typedAngle = null;
    const now = building ?? { fresh: [], ids: [] };
    if (tool === 'polygon' && now.ids.length >= 3 && point.id === now.ids[0]) {
      finish();
      return;
    }
    if (
      now.ids.includes(point.id) ||
      (tool === 'polygon' &&
        now.ids.length >= limits.QUESTION_GRAPH_POLYGON_MAX)
    )
      return;
    building = {
      fresh: find(point.id) ? now.fresh : [...now.fresh, point],
      ids: [...now.ids, point.id],
    };
    if (building.ids.length === CONSTRUCTS[tool]) {
      build();
      finish();
      return;
    }
    host.changed();
    host.redraw();
  };

  /** Drops from the construction under way a point that Undo or a peer took
   * away, so the next click carries on from the points still there. */
  const keepStanding = () => {
    if (!building) return;
    const here = points();
    const fresh = new Set(building.fresh.map(({ id }) => id));
    const ids = building.ids.filter((id) => here.has(id) || fresh.has(id));
    if (ids.length !== building.ids.length) building = { ...building, ids };
  };
  /** Ends the open mark, and a polygon with three corners or more. Like AFFiNE's
   * shape and connector tools, the tool then goes back to the plain one; Point
   * stays on, like AFFiNE's pen, as it never opens one. */
  const finish = () => {
    const open = openMark();
    openId = null;
    if (open && !whole(open))
      write(elements().filter((mark) => mark.id !== open.id));
    keepStanding();
    if (tool === 'polygon' && building && building.ids.length >= 3) build();
    building = null;
    typedAngle = null;
    tool = 'select';
    pointer = null;
    host.changed();
    host.redraw();
  };
  /** A circle round `at`; its handles stretch it into an ellipse. */
  const addCircle = (at: Vec, r: number) => {
    add(circleAt(newId(), at, r));
    finish();
  };
  /** Opens a label for typing: the one near `px`, or a new one right there. */
  const typeLabel = (px: Vec) => {
    commitLabel();
    const label = elements().find(
      (mark): mark is Label => mark.type === 'text' && onLabel(mark, px)
    );
    if (label)
      typing = {
        at: label.coords,
        id: label.id,
        size: label.size,
        text: label.text,
      };
    else if (host.full()) host.refused();
    else typing = { at: loose(px), text: '' };
    host.changed();
  };
  /** Writes the label being typed: emptied, an old one goes. One label, then back
   * to Select, as the other tools do. */
  const commitLabel = () => {
    const open = typing;
    const typed = host.labelText();
    typing = null;
    if (!open || typed === null) return;
    const text = typed.trim().slice(0, limits.QUESTION_GRAPH_LABEL_MAX);
    if (text) {
      const label: GraphElement = {
        coords: open.at,
        id: open.id ?? newId(),
        ...(open.size && { size: open.size }),
        text,
        type: 'text',
      };
      if (!open.id) add(label);
      else if (text !== open.text) replace(label);
    } else if (open.id) remove(new Set([open.id]));
    if (tool === 'label') tool = 'select';
    host.changed();
  };
  /** A press lands where it lifts, so a finger can line it up against the chip. */
  const place = (px: Vec, exact?: Vec) => {
    if (CONSTRUCTS[tool]) {
      construct(px);
      return;
    }
    const at = exact ?? snapped(px);
    const open = openMark();
    if (tool === 'point') {
      // What it catches (board 11). A press on a point, or where it lands
      // on one, adds none over it; on a shape (N1) it keeps that point (a
      // ready-made centre or corner is stored so).
      const caught = exact ? null : landAt(px);
      const on = caught ? caught.point : pointOn(at);
      if (on) shape()?.keep(on.id);
      else
        add({
          coords: caught?.coords ?? at,
          id: newId(),
          name: freePointName(elements()),
          ...(caught?.rule && { rule: caught.rule }),
          type: 'point',
        });
    } else if (tool === 'ellipse') addCircle(at, tickStep(host.view().ppuX));
    else if (tool === 'line' || tool === 'vector' || tool === 'curve') {
      if (
        (open?.type === 'polyline' || open?.type === 'curve') &&
        kindOf(open) === tool
      ) {
        const last = open.coords.at(-1);
        if (last?.[0] === at[0] && last[1] === at[1]) {
          finish();
          return;
        }
        replace({ ...open, coords: [...open.coords, at] });
        const [first] = open.coords;
        const closes =
          open.coords.length > 2 && first[0] === at[0] && first[1] === at[1];
        // A line or vector ends at its second point, a curve once it closes on its
        // first or holds the most points a graph's curve takes.
        if (
          tool !== 'curve' ||
          closes ||
          open.coords.length + 1 >= limits.QUESTION_GRAPH_PATH_MAX
        )
          finish();
        return;
      }
      const id = newId();
      if (
        add(
          tool === 'curve'
            ? { coords: [at], id, type: 'curve' }
            : {
                coords: [at],
                id,
                type: 'polyline',
                ...(tool === 'vector' && { arrow: true }),
              }
        )
      )
        openId = id;
    } else if (tool === 'label') typeLabel(px);
    else if (tool === 'formula') {
      // A click on a formula opens it again; elsewhere a new one goes where it was
      // clicked. One formula, then back to Select.
      const near =
        elements().find(
          (mark): mark is Formula =>
            mark.type === 'formula' && onFormula(mark, px)
        ) ?? null;
      const where = near?.coords ?? loose(px);
      if (!near && host.full()) {
        host.refused();
        return;
      }
      tool = 'select';
      host.changed();
      host.formula(near, where, (latex) => {
        if (latex) {
          const formula: GraphElement = {
            coords: where,
            id: near?.id ?? newId(),
            latex,
            type: 'formula',
            ...(near?.size && { size: near.size }),
          };
          if (near) replace(formula);
          else add(formula);
        } else if (near) remove(new Set([near.id]));
      });
    }
  };

  /** Every mark within the eraser's ring round a pixel joins what it's erasing. */
  const eraseNear = (px: Vec) => {
    for (const mark of elements())
      if (
        !(mark.hidden || fixed(mark.id)) &&
        (mark.type === 'formula'
          ? onFormula(mark, px)
          : distanceTo(mark, px, host.view(), points(), ERASER_SIZE / 2) <=
            ERASER_SIZE / 2)
      )
        erasing?.add(mark.id);
  };

  /** The elements as drawn: dragged copies in their place, erased ones gone. The
   * same array as `elements()` while nothing is dragged or erased. */
  let shownFrom: GraphElement[] | null = null;
  let shownPreview: GraphElement[] | null = null;
  let shownErased = 0;
  let shownList: GraphElement[] = [];
  const shown = (): GraphElement[] => {
    const list = elements();
    const preview = grab?.preview ?? null;
    if (!(preview || erasing?.size)) return list;
    if (
      shownFrom !== list ||
      shownPreview !== preview ||
      shownErased !== (erasing?.size ?? 0)
    ) {
      shownFrom = list;
      shownPreview = preview;
      shownErased = erasing?.size ?? 0;
      const gone = erasing && withDependents(list, erasing);
      shownList = list
        .map((mark) => preview?.find(({ id }) => id === mark.id) ?? mark)
        .filter(({ id }) => !gone?.has(id));
    }
    return shownList;
  };

  /** A mark's stroke over the graph, in `ink` at `width` pixels. */
  const stroke = (
    mark: GraphElement,
    list: GraphElement[],
    ink: string,
    width: number
  ) => {
    const { h, w } = host.size();
    strokeElement(
      ctx,
      { h, w, x: 0, y: 0 },
      host.view(),
      mark,
      ink,
      width,
      list
    );
  };
  const ringFill = () => RING_FILL[host.dark() ? 'dark' : 'light'];
  const dot = ([x, y]: Vec, r: number) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  };
  /** The mark under the pointer or being dragged, in blue with its points ringed. */
  const drawPicked = (
    mark: GraphElement,
    list: GraphElement[],
    ringed: number | null
  ) => {
    stroke(mark, list, HALO, 10);
    stroke(mark, list, BLUE, 2);
    if (mark.type === 'expression') return;
    if (mark.type === 'formula') {
      const box = boxOf(mark);
      if (!box) return;
      ctx.fillStyle = HALO;
      ctx.fillRect(box.x - 4, box.y - 4, box.w + 8, box.h + 8);
      return;
    }
    if (mark.type === 'text') {
      const [x, y] = screen(mark.coords);
      const box = textBox(ctx, mark.text, mark.size ?? LABEL_SIZE, x, y);
      ctx.fillStyle = HALO;
      ctx.fillRect(box.x - 6, box.y - 3, box.w + 12, box.h + 6);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = BLUE;
      const line = (mark.size ?? LABEL_SIZE) * 1.2;
      for (const [i, text] of box.lines.entries())
        ctx.fillText(text, x, y + (i - (box.lines.length - 1) / 2) * line);
      return;
    }
    // A construction's points light with it.
    const at = list === elements() ? points() : pointsById(list);
    const dots = [
      ...pointsOf(mark),
      ...namedPoints(mark).flatMap((id) => {
        const point = at.get(id);
        return point ? [point] : [];
      }),
    ];
    for (const [i, point] of dots.entries()) {
      const xy = screen(point);
      if (i === ringed) {
        ring(xy, 7);
        ctx.fillStyle = BLUE;
        dot(xy, 3);
      } else {
        ctx.fillStyle = BLUE;
        dot(xy, DOT_RADIUS);
      }
    }
  };
  const ring = ([x, y]: Vec, r: number) => {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = ringFill();
    ctx.fill();
    ctx.strokeStyle = BLUE;
    ctx.lineWidth = 2;
    ctx.stroke();
  };
  /** The picked curve point's handles: a line out to each, a square at its end. */
  const drawHandles = (mark: Curve, index: number) => {
    const point = mark.coords[index];
    const at = screen(point);
    for (const handle of pairOf(handlesOf(mark), index, isLoop(mark.coords))) {
      if (samePoint(handle, point)) continue;
      const [x, y] = screen(handle);
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(...at);
      ctx.lineTo(x, y);
      ctx.stroke();
      ctx.fillStyle = ringFill();
      ctx.fillRect(x - 4.5, y - 4.5, 9, 9);
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x - 4.5, y - 4.5, 9, 9);
    }
    ring(at, 6);
  };

  /** What a geometry tool's next point makes of the construction so far,
   * dashed in blue: its first arm or side, then the whole of it. */
  const previewOf = (
    ids: string[],
    list: GraphElement[]
  ): GraphElement | null => {
    const id = 'preview';
    if (tool === 'shape') {
      const at = pointsById(list);
      const [a, b] = ids.map((point) => at.get(point));
      return ids.length === 2 && a && b && !samePoint(a, b)
        ? {
            coords: [...cornersOnSide(shapePick, a, b), a],
            dash: true,
            id,
            type: 'polyline',
          }
        : null;
    }
    if (tool === 'polygon') {
      const at = pointsById(list);
      const coords = ids.flatMap((point) => {
        const corner = at.get(point);
        return corner ? [corner] : [];
      });
      return ids.length > 1
        ? { coords, dash: true, id, type: 'polyline' }
        : null;
    }
    if (ids.length === 2 && tool === 'circle') {
      const mark = constructionOn(ids, pointsById(list), id);
      return mark && mark.type !== 'angle' ? { ...mark, dash: true } : null;
    }
    if (ids.length === 2)
      return { dash: true, id, points: [ids[0], ids[1]], type: 'segment' };
    if (ids.length !== 3) return null;
    const mark = constructionOn(ids, pointsById(list), id);
    if (!mark || mark.type === 'angle') return mark;
    return { ...mark, dash: true };
  };
  /** A geometry tool's work so far: its new points with their names, the
   * construction to where the next click lands, and there a blue ring with
   * the point's name, or a blue dot (with its coordinates on a grid). */
  const drawBuilding = (
    list: GraphElement[],
    paperInk: string,
    width: number
  ) => {
    const now = building ?? { fresh: [], ids: [] };
    const target = pointer && !grab ? landAt(pointer) : null;
    const cursor: Point | null =
      target &&
      (target.point ?? { coords: target.coords, id: '', type: 'point' });
    const drawn = [
      ...list,
      ...now.fresh,
      ...(cursor && !target?.point ? [cursor] : []),
    ];
    const ids =
      cursor && !now.ids.includes(cursor.id)
        ? [...now.ids, cursor.id]
        : now.ids;
    const preview = previewOf(ids, drawn);
    if (preview) stroke(preview, drawn, BLUE, 2);
    ctx.fillStyle = paperInk;
    for (const point of now.fresh) {
      const [x, y] = screen(point.coords);
      if (!dotlessCorners()) dot([x, y], DOT_RADIUS);
      ctx.font = `${LABEL_SIZE}px Arial, sans-serif`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      ctx.fillText(point.name ?? '', x + 6, y - 4);
    }
    if (target) drawLanding(target, drawn, width);
  };
  /** Where the next point lands: a blue ring and the name of a point it
   * lands on, else a blue dot with the tag of what it caught (or its
   * coordinates on a grid), and the guides (board 11). */
  const drawLanding = (caught: Caught, list: GraphElement[], width: number) => {
    drawGuides(caught, list, width);
    const xy = screen(caught.coords);
    if (caught.point) {
      ctx.beginPath();
      ctx.arc(...xy, 10, 0, Math.PI * 2);
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 2;
      ctx.stroke();
      if (caught.point.name) drawNameChip(ctx, caught.point.name, ...xy, width);
      return;
    }
    ctx.fillStyle = BLUE;
    dot(xy, DOT_RADIUS);
    if (caught.tag) drawNameChip(ctx, caught.tag, ...xy, width);
    else if (!shape()) drawChip(ctx, numberText(caught.coords), ...xy, width);
  };
  const toward = (from: Vec, to: Vec): Vec => {
    const d = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1;
    return [(to[0] - from[0]) / d, (to[1] - from[1]) / d];
  };
  /** A right-angle square at `at` along two directions, `k` pixels a side. */
  const square = (at: Vec, u: Vec, v: Vec, k: number) => {
    ctx.beginPath();
    ctx.moveTo(at[0] + u[0] * k, at[1] + u[1] * k);
    ctx.lineTo(at[0] + (u[0] + v[0]) * k, at[1] + (u[1] + v[1]) * k);
    ctx.lineTo(at[0] + v[0] * k, at[1] + v[1] * k);
    ctx.stroke();
  };
  /** What a catch shows (board 11): the angle reading at its corner, the
   * element it caught on lit (a polygon's side alone), a dotted line to the point it lines up with,
   * a tangent's right angle. */
  const drawGuides = (caught: Caught, list: GraphElement[], width: number) => {
    const all = [...outline(), ...list];
    for (const guide of caught.guides) {
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1.5;
      if (guide.kind === 'lit') {
        const mark = all.find(({ id }) => id === guide.id);
        if (!mark) continue;
        // A polygon's side alone, as a segment between its corners.
        const lit: GraphElement =
          mark.type === 'polygon' && guide.side !== undefined
            ? {
                id: mark.id,
                points: [
                  mark.points[guide.side],
                  mark.points[(guide.side + 1) % mark.points.length],
                ],
                type: 'segment',
              }
            : mark;
        stroke({ ...lit, hidden: false }, all, HALO, 8);
      } else if (guide.kind === 'dotted') {
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 4]);
        ctx.beginPath();
        ctx.moveTo(...guide.from);
        ctx.lineTo(...guide.to);
        ctx.stroke();
        ctx.setLineDash([]);
      } else if (guide.kind === 'square') {
        const at = screen(guide.at);
        const [u, v] = guide.toward.map((xy) => toward(at, screen(xy)));
        square(at, u, v, 10);
      } else drawTurn(guide, width);
    }
  };
  /** The angle reading (P1): its arc, or the square at 90°, and its size in
   * a chip; the number typed while it is being typed. */
  const drawTurn = (guide: Extract<Guide, { kind: 'turn' }>, width: number) => {
    const [vx, vy] = guide.vertex;
    const end = guide.start + guide.sweep;
    if (guide.right)
      square(
        guide.vertex,
        [Math.cos(guide.start), Math.sin(guide.start)],
        [Math.cos(end), Math.sin(end)],
        12
      );
    else {
      ctx.beginPath();
      ctx.arc(vx, vy, 40, guide.start, end, guide.sweep < 0);
      ctx.stroke();
    }
    const middle = guide.start + guide.sweep / 2;
    drawTagChip(
      ctx,
      guide.typed === null ? degreesText(guide.degrees) : `${guide.typed}°`,
      vx + 62 * Math.cos(middle),
      vy + 62 * Math.sin(middle),
      width
    );
  };

  /** What the tools show over the drawn graph (`shown()`), in the frame's pixels:
   * the picked and selected marks, handles, frames, the selection box, the eraser's
   * trail and where the next click lands. */
  const drawOverlay = (paperInk: string) => {
    const list = shown();
    const view = host.view();
    const { w: width } = host.size();
    const preview = grab?.preview;
    // The open mark's points, and those of the mark under the pointer or held: a
    // line's, curve's or ellipse's show only then (Epo 2026-11-08).
    ctx.fillStyle = paperInk;
    for (const mark of list) {
      if (
        !(
          mark.type === 'polyline' ||
          mark.type === 'curve' ||
          mark.type === 'ellipse'
        ) ||
        !(
          mark.id === openId ||
          mark.id === near ||
          mark.id === grab?.id ||
          selected.has(mark.id)
        )
      )
        continue;
      for (const point of pointsOf(mark)) dot(screen(point), DOT_RADIUS);
    }
    const picked = preview ? grab : hover;
    const inFrame = framed(list);
    for (const chosen of list)
      if (
        (selected.has(chosen.id) || hot === chosen.id) &&
        chosen.id !== picked?.id &&
        chosen !== inFrame
      )
        drawPicked(chosen, list, null);
    const mark = picked && list.find(({ id }) => id === picked.id);
    if (picked && mark && mark !== inFrame)
      drawPicked(
        mark,
        list,
        preview && grab?.handle !== undefined ? null : picked.index
      );
    const curve = tool === 'select' && editingCurve();
    if (curve && editing) {
      const drawn = list.find(({ id }) => id === curve.id);
      if (drawn?.type === 'curve') drawHandles(drawn, editing.index);
    }
    if (bendHover && !grab) ring(bendHover, 5);
    if (preview && dragCaught) {
      drawGuides(dragCaught, list, width);
      if (dragCaught.tag)
        drawNameChip(ctx, dragCaught.tag, ...screen(dragCaught.coords), width);
    }
    const frameBox = inFrame && boxOf(inFrame);
    if (frameBox) drawTextFrame(ctx, frameBox, host.accent(), ringFill());
    if (preview && grab?.index != null && !shape()) {
      const at = pointsOf(preview[0])[grab.index];
      if (at) drawChip(ctx, numberText(at), ...screen(at), width);
    }
    host.trail.draw(ctx);
    if (boxing) {
      const { from, to } = boxing;
      ctx.fillStyle = 'rgba(30, 150, 235, 0.08)';
      ctx.strokeStyle = BLUE;
      ctx.lineWidth = 1;
      ctx.fillRect(from[0], from[1], to[0] - from[0], to[1] - from[1]);
      ctx.strokeRect(from[0], from[1], to[0] - from[0], to[1] - from[1]);
    }
    if (CONSTRUCTS[tool]) {
      drawBuilding(list, paperInk, width);
      return;
    }
    if (
      !pointer ||
      grab ||
      tool === 'select' ||
      tool === 'erase' ||
      tool === 'label'
    )
      return;
    if (tool === 'point') {
      drawLanding(landAt(pointer), list, width);
      return;
    }
    // Over a point, the next click lands on it (closing a curve on its first, say).
    const under = hover?.index != null && find(hover.id);
    const at =
      under && hover?.index != null
        ? pointsOf(under)[hover.index]
        : snapped(pointer);
    const open = openMark();
    if (open?.type === 'curve')
      stroke({ ...open, coords: [...open.coords, at] }, list, BLUE, 2);
    else if (open?.type === 'polyline')
      stroke(
        { ...open, coords: [...open.coords.slice(-1), at] },
        list,
        BLUE,
        2
      );
    ctx.strokeStyle = BLUE;
    ctx.fillStyle = BLUE;
    ctx.lineWidth = 2;
    const [ax, ay] = screen(at);
    if (sizing?.r) {
      // The circle being sized, and its radius.
      const [cx, cy] = screen(sizing.centre);
      const [rx, ry] = [sizing.r * view.ppuX, sizing.r * view.ppuY];
      ctx.beginPath();
      ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
      ctx.stroke();
      dot([cx, cy], 4.5);
      drawChip(
        ctx,
        `r = ${axisNumber(sizing.r, minors()[0])}`,
        cx + rx,
        cy,
        width
      );
      return;
    }
    if (tool === 'ellipse') {
      // The circle a click places.
      const r = tickStep(view.ppuX);
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.ellipse(ax, ay, r * view.ppuX, r * view.ppuY, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    // A shape's figure has no axes to measure from: only where it lands.
    if (shape()) {
      dot([ax, ay], 4.5);
      return;
    }
    const [ox, oy] = screen([0, 0]);
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(ax, ay);
    ctx.lineTo(ax, oy);
    ctx.moveTo(ax, ay);
    ctx.lineTo(ox, ay);
    ctx.stroke();
    ctx.setLineDash([]);
    dot([ax, ay], 4.5);
    drawChip(ctx, numberText(at), ax, ay, width);
  };

  /** The primary pointers down here; a second one hands the press to the gestures. */
  const pointers = new Map<number, Vec>();
  let pressed = false;
  const down = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const at = host.local(event);
    pointers.set(event.pointerId, at);
    if (pointers.size === 2) {
      pressed = false;
      pointer = null;
      grab = null;
      boxing = null;
      host.redraw();
      return;
    }
    pressed = true;
    pointer = at;
    free = event.altKey;
    nudging = null;
    // A Shapes press lands its first corner; the release lands the next, or
    // a click waits for one (K1).
    if (tool === 'shape' && !building) {
      construct(at);
      return;
    }
    if (tool === 'erase') {
      erasing = new Set();
      host.trail.start(at);
      eraseNear(at);
      host.redraw();
      return;
    }
    const pulled = !pointAt(at) && cornerAt(at);
    if (pulled) {
      grab = { ...pulled, index: null, preview: null, start: at };
      host.redraw();
      return;
    }
    const knob = knobAt(at);
    if (knob) {
      grab = {
        handle: knob.side,
        id: knob.id,
        index: knob.index,
        preview: null,
        start: at,
      };
      host.redraw();
      return;
    }
    const bending = bendAt(at);
    if (bending) {
      grab = {
        bend: bending.bend,
        id: bending.id,
        index: null,
        preview: null,
        start: at,
      };
      host.redraw();
      return;
    }
    const target = pickable(at);
    grab = target && { ...target, preview: null, start: at };
    if (tool === 'select' && !target)
      boxing = { adding: event.shiftKey, from: at, to: at };
    sizing =
      tool === 'ellipse' && !grab
        ? { centre: snapped(at), r: null, start: at }
        : null;
    host.redraw();
  };
  const move = (event: PointerEvent) => {
    const at = host.local(event);
    free = event.altKey;
    const last = pointers.get(event.pointerId);
    if (last) pointers.set(event.pointerId, at);
    // The gestures have a middle-button drag or a pinch.
    if (event.buttons & 4 || (last && pointers.size === 2)) return;
    if (erasing && last && pressed) {
      for (const px of alongDrag(last, at)) eraseNear(px);
      host.trail.add(at);
      pointer = at;
      host.redraw();
      return;
    }
    if (sizing && last && pressed) {
      if (
        sizing.r === null &&
        Math.hypot(at[0] - sizing.start[0], at[1] - sizing.start[1]) <
          PIXELS_TO_DRAG
      )
        return;
      const [x, y] = plane(at);
      const step = minors()[0];
      sizing.r = Math.max(
        step,
        snapTo(Math.hypot(x - sizing.centre[0], y - sizing.centre[1]), step)
      );
      host.redraw();
      return;
    }
    const picked = grab && find(grab.id);
    if (grab && picked && last && pressed) {
      if (
        !grab.preview &&
        Math.hypot(at[0] - grab.start[0], at[1] - grab.start[1]) <
          PIXELS_TO_DRAG
      )
        return;
      if (
        grab.corner !== undefined &&
        (picked.type === 'text' || picked.type === 'formula')
      ) {
        const plain = picked.type === 'text' ? LABEL_SIZE : FORMULA_SIZE;
        const size = draggedSize(
          picked.size ?? plain,
          screen(picked.coords),
          grab.start,
          at,
          TEXT_SIZES
        );
        // Back at the plain size it stores none, so a drag there and back is no step.
        const { size: _, ...unsized } = picked;
        grab.preview = [size === plain ? unsized : { ...picked, size }];
        canvas.style.cursor = CORNER_CURSOR[grab.corner];
        host.redraw();
        return;
      }
      if (
        grab.handle !== undefined &&
        grab.index !== null &&
        picked.type === 'curve'
      ) {
        grab.preview = [
          pulledHandle(
            picked,
            grab.index,
            grab.handle,
            plane(at),
            event.altKey
          ),
        ];
        canvas.style.cursor = 'grabbing';
        host.redraw();
        return;
      }
      if (grab.bend && picked.type === 'curve') {
        grab.preview = [bent(picked, grab.bend, plane(at))];
        canvas.style.cursor = 'grabbing';
        host.redraw();
        return;
      }
      // A formula row's curve is not dragged: its row is retyped.
      if (picked.type === 'expression') return;
      const [from, to] = [plane(grab.start), plane(at)];
      // A whole mark lands its first point (an ellipse its middle) on the grid, a polar
      // one's rings and spokes included, so one off it from before comes back. A label
      // goes where it's dragged, as it's placed where it's clicked (Epo 2026-11-13).
      const anchor =
        picked.type === 'ellipse'
          ? picked.center
          : (pointsOf(picked)[0] ?? points().get(namedPoints(picked)[0]));
      // A point on its own catches as a placed one does (board 11).
      if (
        picked.type === 'point' &&
        !(selected.has(picked.id) && selected.size > 1)
      ) {
        grab.preview = dragPoint(picked, at);
        canvas.style.cursor = 'grabbing';
        host.redraw();
        return;
      }
      if (grab.index === null) {
        if (!anchor) return;
        const dragged: Vec = [
          anchor[0] + to[0] - from[0],
          anchor[1] + to[1] - from[1],
        ];
        const landed =
          picked.type === 'text'
            ? dragged
            : onGrid()
              ? snapPlane(dragged)
              : tenths(dragged);
        const by: Vec = [landed[0] - anchor[0], landed[1] - anchor[1]];
        // One of several selected marks takes them all along.
        grab.preview = holdMoved(
          movedGroup(
            elements(),
            selected.has(picked.id) ? selected : new Set([picked.id]),
            by
          )
        );
      } else
        grab.preview = holdMoved([
          moved(picked, grab.index, snapped(at), event.shiftKey),
        ]);
      canvas.style.cursor = 'grabbing';
      host.redraw();
      return;
    }
    if (boxing && last && pressed) {
      boxing.to = at;
      host.redraw();
      return;
    }
    const mouse = !last && event.pointerType === 'mouse';
    pointer = last || event.pointerType === 'mouse' ? at : null;
    hover = mouse ? pickable(at) : null;
    near = mouse ? (pointAt(at)?.id ?? markAt(at)?.id ?? null) : null;
    const knob = mouse && knobAt(at);
    bendHover = mouse && !knob ? (bendAt(at)?.at ?? null) : null;
    const corner = !last && cornerAt(at);
    canvas.style.cursor = corner
      ? CORNER_CURSOR[corner.corner]
      : hover || bendHover || knob
        ? 'grab'
        : '';
    host.redraw();
  };
  const up = (event: PointerEvent) => {
    if (event.button === 1) return;
    const was = pointers.get(event.pointerId);
    pointers.delete(event.pointerId);
    const boxed = boxing;
    boxing = null;
    const held = grab;
    grab = null;
    dragCaught = null;
    canvas.style.cursor = '';
    const sized = sizing;
    sizing = null;
    const erased = erasing;
    erasing = null;
    if (erased) {
      host.trail.end();
      if (erased.size) remove(erased);
    } else if (sized && was && pressed) {
      // Dragged, the size it was dragged to; a click, a grid step round.
      addCircle(sized.centre, sized.r ?? tickStep(host.view().ppuX));
    } else if (held?.preview) {
      // Only what moved: a drag back to where it was writes nothing.
      const changed = held.preview.filter(
        (mark) => !sameJson(mark, find(mark.id))
      );
      if (changed.length)
        write(
          elements().map(
            (mark) => changed.find(({ id }) => id === mark.id) ?? mark
          )
        );
      if (tool === 'select' && !selected.has(held.id))
        selected = event.shiftKey
          ? new Set([...selected, held.id])
          : new Set([held.id]);
    } else if (boxed && pressed) {
      // A click on empty paper lets go; a box picks all it touches, Shift adding.
      const caught = elements()
        .filter(
          (mark) =>
            !mark.hidden &&
            touches(
              mark,
              boxed.from,
              boxed.to,
              host.view(),
              points(),
              ctx,
              LABEL_SIZE
            )
        )
        .map(({ id }) => id);
      const dragged =
        Math.hypot(boxed.to[0] - boxed.from[0], boxed.to[1] - boxed.from[1]) >=
        PIXELS_TO_DRAG;
      if (boxed.adding)
        selected = new Set([...selected, ...(dragged ? caught : [])]);
      else selected = new Set(dragged ? caught : []);
    } else if (was && pressed && tool === 'select' && held) {
      // A click picks the mark under it; with Shift it's added or taken away.
      const next = new Set(event.shiftKey ? selected : []);
      if (event.shiftKey && selected.has(held.id)) next.delete(held.id);
      else next.add(held.id);
      selected = next;
      if (find(held.id)?.type === 'expression')
        curvePick = { at: plane(held.start), id: held.id };
    } else if (was && pressed && tool !== 'select') {
      // A tap on a point does the tool's job right at it: Line starts from it.
      const mark = held && find(held.id);
      place(
        host.local(event),
        mark && held?.index != null ? pointsOf(mark)[held.index] : undefined
      );
    }
    // Select on a curve's point picks it, its handles showing; a handle or a bend
    // keeps it; anything else lets go.
    if (
      tool === 'select' &&
      pressed &&
      held?.handle === undefined &&
      !held?.bend
    ) {
      const mark = held && find(held.id);
      editing =
        held && mark?.type === 'curve' && held.index !== null
          ? { id: held.id, index: held.index }
          : null;
    }
    pressed = false;
    if (event.pointerType !== 'mouse') pointer = null;
    host.changed();
    host.redraw();
  };
  const cancel = (event: PointerEvent) => {
    pointers.delete(event.pointerId);
    pressed = false;
    grab = null;
    dragCaught = null;
    sizing = null;
    erasing = null;
    boxing = null;
    host.trail.end();
    host.redraw();
  };
  const leave = () => {
    pointer = null;
    hover = null;
    near = null;
    bendHover = null;
    host.redraw();
  };
  // A double click on a curve's point makes it a corner, or smooth again (K1).
  // With Select, a double click on a label edits it and on empty paper places one,
  // as on the canvas (Epo 2026-11-13).
  const doubleClick = (event: MouseEvent) => {
    if (tool !== 'select') return;
    const px = host.local(event);
    const point = pointAt(px);
    const mark = point && find(point.id);
    if (!point) {
      const under = markAt(px);
      if (!under || under.type === 'text') {
        selected = new Set();
        editing = null;
        typeLabel(px);
        host.redraw();
      }
      return;
    }
    if (mark?.type !== 'curve') return;
    replace(toggledCorner(mark, point.index));
    editing = { id: mark.id, index: point.index };
    host.redraw();
  };

  const pick = (id: Tool) => {
    commitLabel();
    finish();
    hover = null;
    selected = new Set();
    editing = null;
    tool = id;
    host.changed();
  };

  return {
    /** Listens for the tools' presses on the canvas; returns the cleanup. */
    attach() {
      canvas.addEventListener('pointerdown', down);
      canvas.addEventListener('pointermove', move);
      canvas.addEventListener('pointerup', up);
      canvas.addEventListener('pointercancel', cancel);
      canvas.addEventListener('pointerleave', leave);
      canvas.addEventListener('dblclick', doubleClick);
      return () => {
        canvas.removeEventListener('pointerdown', down);
        canvas.removeEventListener('pointermove', move);
        canvas.removeEventListener('pointerup', up);
        canvas.removeEventListener('pointercancel', cancel);
        canvas.removeEventListener('pointerleave', leave);
        canvas.removeEventListener('dblclick', doubleClick);
      };
    },
    /** Use the current points even if a peer moved one while the menu was open.
     * The auxiliary point and its line are one undo step. */
    canConstruct(rule: ConstructionRule) {
      return (
        host.measures() &&
        !!newConstructionPoint(rule, points(), shape()?.reach?.())
      );
    },
    /** The one point or construction Select has picked, for the bar over it
     * (Epo 2026-12-05, D1); null while anything else is going on. */
    chosen() {
      if (tool !== 'select' || selected.size !== 1 || grab || typing)
        return null;
      const [id] = selected;
      const mark = find(id);
      return mark && BARRED.has(mark.type) ? mark : null;
    },
    /** Lets go of what is selected and being typed (Clear all). */
    clear() {
      typing = null;
      openId = null;
      building = null;
      selected = new Set();
      editing = null;
      hot = null;
    },
    commitLabel,
    construct(rule: ConstructionRule) {
      if (!host.measures()) return false;
      const at = points();
      const coords = newConstructionPoint(rule, at, shape()?.reach?.());
      if (!coords) return false;
      const direction =
        rule.kind === 'parallel' || rule.kind === 'perpendicular';
      const point: Point = {
        coords,
        id: newId(),
        rule,
        type: 'point',
        ...(direction
          ? { dotless: true }
          : { name: freePointName(elements()) }),
      };
      if (rule.kind === 'divide') return addAll([point]);
      const pair: [string, string] = [rule.from, point.id];
      return addAll([
        point,
        direction
          ? { id: newId(), points: pair, type: 'line' }
          : { id: newId(), points: pair, type: 'segment' },
      ]);
    },
    /** Whether Delete changes this mark: not a point that stays with no name
     * left, nor a shape's own not stored. */
    deletable(id: string) {
      const list = elements();
      const mark = list.find((element) => element.id === id);
      return Boolean(
        mark &&
          !(
            mark.type === 'point' &&
            stays(mark, list, new Set([id])) &&
            (!mark.name || fixed(id))
          )
      );
    },
    /** Delete or Backspace: removes what's selected and what is built on it,
     * a point that stays (`stays`) losing its name instead and staying
     * selected; true when something changed. */
    deleteSelected() {
      const list = elements();
      const staying = new Set(
        list
          .filter(
            (element) =>
              selected.has(element.id) && stays(element, list, selected)
          )
          .map(({ id }) => id)
      );
      const gone = withDependents(
        list,
        new Set([...selected].filter((id) => !staying.has(id)))
      );
      let changed = false;
      const next = list.flatMap((element): GraphElement[] => {
        if (gone.has(element.id)) {
          changed = true;
          return [];
        }
        if (
          !(
            element.type === 'point' &&
            element.name &&
            staying.has(element.id) &&
            !fixed(element.id)
          )
        )
          return [element];
        changed = true;
        const { name: _, ...rest } = element;
        return [rest];
      });
      if (!changed) return false;
      write(next);
      selected = new Set([...selected].filter((id) => staying.has(id)));
      editing = null;
      host.changed();
      host.redraw();
      return true;
    },
    drawOverlay,
    /** Escape: ends the label being typed, lets go of the selection or ends the open
     * mark, in that order; false when there was none. */
    escape() {
      if (typedAngle !== null) {
        typedAngle = null;
        host.redraw();
        return true;
      }
      if (typing) {
        typing = null;
        host.changed();
        return true;
      }
      // Only what is still there counts: a row deleted from the list may
      // have left its id selected.
      if (elements().some(({ id }) => selected.has(id))) {
        selected = new Set();
        editing = null;
        host.changed();
        host.redraw();
        return true;
      }
      selected = new Set();
      if (!(openMark() || building)) return false;
      // Escape ends a polygon of three corners or more as Finish does, as it
      // ends a curve; a construction short of its points goes.
      finish();
      return true;
    },
    finish,
    /** The open line's, curve's or polygon's Finish button's text, when one is
     * open. */
    finishLabel() {
      const open = openMark();
      if (tool === 'polygon' && building && building.ids.length >= 3)
        return m.drawing_board_finish_polygon();
      return open?.type === 'curve'
        ? m.drawing_board_finish_curve()
        : open?.type === 'polyline' && !open.arrow
          ? m.drawing_board_finish_line()
          : null;
    },
    /** Leaving the editor: the label typed is written, a polygon of three
     * corners or more is kept, and a line or curve with one point goes. */
    leave() {
      commitLabel();
      openId = null;
      keepStanding();
      if (tool === 'polygon' && building && building.ids.length >= 3) build();
      building = null;
      const list = elements();
      if (!list.every(whole)) write(list.filter(whole));
    },
    /** Where an element sits on screen, in the frame's pixels, its marks
     * included: the bar goes over it. */
    markBox(mark: GraphElement) {
      const at = points();
      const named = namedPoints(mark).flatMap((id) => {
        const point = at.get(id);
        return point ? [point] : [];
      });
      const spots = [...pointsOf(mark), ...named].map(screen);
      if (mark.type === 'expression') {
        const { w, h } = host.size();
        spots.push(
          curvePick?.id === mark.id ? screen(curvePick.at) : [w / 2, h / 2]
        );
      }
      if (!spots.length) return null;
      // An angle's arcs round its vertex, a point's name beside it.
      const reachX =
        mark.type === 'circle' ? mark.radius * host.view().ppuX : 28;
      const reachY =
        mark.type === 'circle' ? mark.radius * host.view().ppuY : 28;
      const centre = mark.type === 'circle' || mark.type === 'angle';
      const [cx, cy] = spots[mark.type === 'angle' ? 1 : 0];
      const xs = centre ? [cx - reachX, cx + reachX] : spots.map(([x]) => x);
      const ys = centre ? [cy - reachY, cy + reachY] : spots.map(([, y]) => y);
      if (mark.type === 'point') ys.push(cy - reachY);
      return {
        bottom: Math.max(...ys),
        left: Math.min(...xs),
        right: Math.max(...xs),
        top: Math.min(...ys),
      };
    },
    /** Arrow keys (P7): what is selected moves a pixel, ten with Shift (the
     * caller's step), a ruled point along what it stands on unless that
     * moves too; true when there was something to move. A run of presses
     * is one step. */
    nudge(dx: number, dy: number) {
      const list = elements();
      const group = new Set(
        list.filter(({ id }) => selected.has(id)).map(({ id }) => id)
      );
      if (tool !== 'select' || !group.size) return false;
      const view = host.view();
      const by: Vec = [dx / view.ppuX, -dy / view.ppuY];
      const moved = movedGroup(list, group, by);
      // A point on a side nudged with the side goes along, its rule kept.
      const moving = movingWith(
        list,
        moved.map(({ id }) => id)
      );
      const changed = holdMoved(
        moved.map((mark) =>
          mark.type === 'point' &&
          mark.rule &&
          !ruleRefs(mark.rule).some((id) => moving.has(id))
            ? slid(mark, mark.coords, [...outline(), ...list])
            : mark
        )
      ).filter((mark) => !sameJson(mark, find(mark.id)));
      if (changed.length) {
        // Joined while the press before wrote last, on this selection, and
        // the elements are as it left them (no Undo, row edit or co-editor's
        // change since). A shape's corner refits its frame, moving what was
        // written, so its run holds while the selection does: the board joins
        // only the step it last wrote, which an Undo takes off.
        const join =
          nudging?.selected === selected &&
          (shape() !== null || nudging.wrote === list);
        host.write(
          settled(
            list.map((mark) => changed.find(({ id }) => id === mark.id) ?? mark)
          ),
          join
        );
        nudging = { selected, wrote: elements() };
      }
      host.redraw();
      return true;
    },
    pick,
    /** Picks the Shapes tool with what it builds (F1, N1). */
    pickShape(next: ShapePick) {
      pick('shape');
      shapePick = next;
      host.changed();
    },
    /** Selects one element, as a click on it does (a label row's field
     * focused, Epo 2026-11-18). */
    select(id: string | null, add = false) {
      // Only under Select, as a click picks, and only what the graph holds;
      // null lets go of it all, as a click on nothing does.
      if (tool !== 'select') return;
      if (id && !elements().some((each) => each.id === id)) return;
      const next = new Set(add ? selected : []);
      if (id) next.add(id);
      if (!editing && sameSet(next, selected)) return;
      selected = next;
      editing = null;
      host.changed();
      host.redraw();
    },
    /** Whether a row's element is selected. */
    selected: (id: string) => selected.has(id),
    /** Lights a row's element on the graph, or none. */
    setHot(id: string | null) {
      if (hot === id) return;
      hot = id;
      host.redraw();
    },
    /** What the Shapes tool builds. */
    shapePick: () => shapePick,
    /** A tool's letter key (`P`), true when it was one. */
    shortcut(key: string) {
      const found = toolsFor(host.polar(), shape()?.tools).find(
        (each) => each.key === key
      );
      if (found) pick(found.id);
      return Boolean(found);
    },
    shown,
    /** A pixel on the graph landed on its grid, as the tools land points. */
    snapped,
    tool: () => tool,
    /** A key while a point is being placed (P1): digits and a point type its
     * angle, Backspace takes one back, Enter places it there; true when the
     * key was taken. */
    typeAngle(key: string) {
      if (!(CONSTRUCTS[tool] && building?.ids.length && pointer)) return false;
      if (ANGLE_KEY.test(key)) {
        typedAngle = `${typedAngle ?? ''}${key}`.slice(0, 6);
      } else if (key === 'Backspace' && typedAngle) {
        typedAngle = typedAngle.slice(0, -1) || null;
      } else if (key === 'Enter' && typedAngle) {
        construct(pointer);
      } else return false;
      host.redraw();
      return true;
    },
    typing: () => typing,
    /** One element changed, as one step (the bar's choices). */
    update(mark: GraphElement) {
      replace(mark);
      host.changed();
      host.redraw();
    },
  };
}

const sameSet = (a: Set<string>, b: Set<string>) =>
  a.size === b.size && [...a].every((each) => b.has(each));
