/* A canvas shape's figure on the board (Epo 2026-12-06, N1, F1): drawn over
 * the shape and under its text by BlockSuite's shape renderer (vendored local
 * change 87), its reach part of the shape's own (local change 89), and edited
 * in the page's graph editor over the board, as a plane card is (R1), with
 * the shape's outline under the marks catching points. A dragged corner makes
 * the shape a `polygon` of its own corners (local change 88), made `from` its
 * type, whose marks it keeps on the box they were made on (`marksFrame`),
 * writing none. The model is shapeMarks.ts. */
import type {
  CanvasRenderer,
  SurfaceBlockComponent,
} from '@blocksuite/affine/blocks/surface';
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import { Bound, type SerializedXYWH } from '@blocksuite/affine/global/gfx';
import {
  DefaultTheme,
  MindmapElementModel,
  type ShapeElementModel,
  shapeMarksReach,
} from '@blocksuite/affine/model';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import * as Y from 'yjs';
import { userToast } from '@/components/ui/userToast';
import { DOT_RADIUS, drawMarks } from '@/features/graph/draw';
import {
  type ElementEntry,
  isElementEntry,
  readElements,
  writeElements,
} from '@/features/graph/keyed';
import {
  distanceTo,
  namedPoints,
  pointsById,
  textBoxOf,
} from '@/features/graph/marks';
import {
  type GraphElement,
  LABEL_SIZE,
  type Vec,
} from '@/features/graph/model';
import type { ShapeEditing } from '@/features/graph/planeEditing';
import { outsideReach, ruleRefs, settle } from '@/features/graph/rules';
import { feetFit, freePointName } from '@/features/graph/tools';
import type { View } from '@/features/graph/view';
import type {
  BoundFigure,
  FigureBinding,
} from '@/features/questions/figureBinding';
import { m } from '@/i18n';
import { cardPaper } from './boardData';
import { boardEditorSession } from './boardEditorShell';
import { planeOpenerOf } from './boardPlaneEditor';
import { serverDrawnBoard } from './boardTools';
import {
  isMarkedShape,
  isMarksFrame,
  type MarkedShape,
  type MarksFrame,
  markCorners,
  markOfGraph,
  marksBox,
  marksToGraph,
  markTypeOf,
  type Outline,
  outlineElement,
  outlineOf,
  PLACE_REACH,
  placeAt,
  readyPlaces,
  SHAPE_MARKS_MAX,
  SHAPE_TOOLS,
  type ShapeMark,
  takesMarks,
} from './shapeMarks';

/** Whether the Marks editor opens on a shape: one that takes marks, not
 * locked and not a mind map's node. */
export const marksOpenOn = (model: ShapeElementModel) =>
  takesMarks(model) &&
  !model.isLocked() &&
  !(model.group instanceof MindmapElementModel);

/** The marks in order, read once per change to them; the map itself is part
 * of the key, as an Undo or a peer may take it away or bring another. */
const lists = new WeakMap<
  ShapeElementModel,
  { list: ShapeMark[]; map: unknown; seen: number }
>();
export function markListOf(model: ShapeElementModel): ShapeMark[] {
  const known = lists.get(model);
  const map = model.marks;
  if (known?.seen === model.marksSeen && known.map === map) return known.list;
  const entries: [string, ElementEntry<ShapeMark>][] = [];
  for (const [id, value] of map?.entries() ?? [])
    if (isElementEntry(value, id))
      entries.push([id, value as ElementEntry<ShapeMark>]);
  const list = readElements(entries);
  lists.set(model, { list, map, seen: model.marksSeen });
  return list;
}

/** The shape's type as BlockSuite draws it, the type its marks are made on
 * (a `polygon` keeps the one it was made from), and its corners in mark
 * order. */
const shapeOf = (model: ShapeElementModel) => model.shapeType as MarkedShape;
const markTypeOfModel = (model: ShapeElementModel) =>
  markTypeOf({
    corners: model.corners,
    from: model.from,
    shapeType: shapeOf(model),
  });
const cornersOf = (model: ShapeElementModel) =>
  markCorners(shapeOf(model), model.corners);
/** The shape's ready-made points: its centre or corners. */
const readyOf = (model: ShapeElementModel) =>
  readyPlaces(markTypeOfModel(model), cornersOf(model).length);
/** Whether `id` is one of the shape's ready-made points. */
const isReady = (model: ShapeElementModel, id: string) =>
  readyOf(model).some((ready) => ready.id === id);
/** Whether a mark with this id is stored on the shape. */
const isStored = (model: ShapeElementModel, id: string) =>
  markListOf(model).some((mark) => mark.id === id);

/** The outline of a shape that takes marks, as BlockSuite draws it now. */
const outlineOfModel = (
  model: ShapeElementModel,
  w = model.deserializedXYWH[2],
  h = model.deserializedXYWH[3]
) =>
  outlineOf({
    corners: model.corners,
    h,
    marksFrame: model.marksFrame,
    shapeType: shapeOf(model),
    strokeWidth: model.strokeWidth,
    w,
  });
/** Board pixels a frame unit is wide and high. */
const scaleOf = ({ size, span }: Outline): Vec => [
  size[0] / span[0],
  size[1] / span[1],
];

/** Where a shape's frame sits on the board: its box's middle and turn, its
 * type, its own corners (as stored) and its outline. */
type Frame = {
  corners: string;
  middle: Vec;
  outline: Outline;
  rotate: number;
  shapeType: MarkedShape;
};
function frameOf(model: ShapeElementModel): Frame {
  const [x, y, w, h] = model.deserializedXYWH;
  return {
    corners: JSON.stringify(model.corners ?? null),
    middle: [x + w / 2, y + h / 2],
    outline: outlineOfModel(model),
    rotate: model.rotate,
    shapeType: shapeOf(model),
  };
}
/** How far `to`'s middle is from `from`'s, in `to`'s frame units (y up). */
function shiftOf(from: Frame, to: Frame): Vec {
  const [dx, dy] = [
    to.middle[0] - from.middle[0],
    to.middle[1] - from.middle[1],
  ];
  const turn = (to.rotate * Math.PI) / 180;
  const [kx, ky] = scaleOf(to.outline);
  return [
    tidy((dx * Math.cos(turn) + dy * Math.sin(turn)) / kx),
    tidy((dx * Math.sin(turn) - dy * Math.cos(turn)) / ky),
  ];
}

/** What a shape's marks draw as, kept while nothing they are drawn from
 * changes: the board draws every frame of a pan. */
type Drawn = {
  elements: GraphElement[];
  /** Where they reach, as the extent hook gives it; null till asked. */
  extent: [number, number, number, number] | null | undefined;
  from: unknown[];
  outline: Outline;
};
const drawn = new WeakMap<ShapeElementModel, Drawn>();
function drawnMarks(model: ShapeElementModel): Drawn {
  const stored = markListOf(model);
  const pending = resizePreview.get(model);
  const marks =
    pending && pending.xywh === model.xywh && pending.stored === stored
      ? pending.next
      : stored;
  const from = [
    marks,
    model.xywh,
    model.strokeWidth,
    model.shapeType,
    model.corners,
    model.from,
    model.marksFrame,
  ];
  const known = drawn.get(model);
  if (known?.from.every((value, i) => value === from[i])) return known;
  const outline = outlineOfModel(model);
  const next: Drawn = {
    elements: marksToGraph(marks, markTypeOfModel(model), outline),
    extent: undefined,
    from,
    outline,
  };
  drawn.set(model, next);
  return next;
}

// The figure reaches as far as its marks (local change 89): their box in
// board units from the shape's top left, unrotated.
shapeMarksPainter.extent = (model) => {
  if (!takesMarks(model)) return null;
  const known = drawnMarks(model);
  if (known.extent !== undefined) return known.extent;
  const [kx, ky] = scaleOf(known.outline);
  const box = marksBox(known.elements, [kx, ky]);
  const [w, h] = known.outline.size;
  const inset = Math.max(model.strokeWidth, 0) / 2;
  known.extent = box
    ? [
        inset + w / 2 + box[0] * kx,
        inset + h / 2 - box[3] * ky,
        (box[2] - box[0]) * kx,
        (box[3] - box[1]) * ky,
      ]
    : null;
  return known.extent;
};

/** How near a press on the board takes the shape by a mark: screen pixels
 * past a dot, a stroke or a label's text, a named point's name beside its
 * dot in board units. */
const HIT_PX = 4;
const NAME_ROOM = 16;
let measurer: CanvasRenderingContext2D | null = null;

// A press on a mark takes the shape (local change 89), not one on the empty
// paper between its marks: the point is in board units from the shape's top
// left, unrotated.
shapeMarksPainter.hit = (model, [x, y], zoom) => {
  if (!takesMarks(model)) return false;
  const { elements, outline } = drawnMarks(model);
  const [, , w, h] = model.deserializedXYWH;
  const [kx, ky] = scaleOf(outline);
  // The frame as `paint` draws it: its middle at the box's.
  const view: View = { left: -w / 2 / kx, ppuX: kx, ppuY: ky, top: h / 2 / ky };
  const reach = HIT_PX / zoom;
  const points = pointsById(elements);
  return elements.some((element) => {
    if (element.hidden) return false;
    if (element.type === 'text') {
      measurer ??= document.createElement('canvas').getContext('2d');
      if (!measurer) throw new Error('No canvas to measure mark labels');
      const box = textBoxOf(element, view, measurer, LABEL_SIZE);
      return (
        box !== null &&
        x >= box.x - reach &&
        x <= box.x + box.w + reach &&
        y >= box.y - reach &&
        y <= box.y + box.h + reach
      );
    }
    if (element.type === 'point' && element.name && element.labelOffset) {
      const [dx, dy] = element.labelOffset;
      const r = reach + DOT_RADIUS + NAME_ROOM;
      if (distanceTo(element, [x - dx, y - dy], view, points, r) <= r)
        return true;
    }
    const near =
      reach +
      (element.type === 'point'
        ? DOT_RADIUS + (element.name && !element.labelOffset ? NAME_ROOM : 0)
        : Math.max(model.strokeWidth, 0) / 2);
    return distanceTo(element, [x, y], view, points, near) <= near;
  });
};

/** The shape's line colour as the board draws it now. */
const strokeInk = (model: ShapeElementModel, renderer: CanvasRenderer) =>
  renderer.getColorValue(
    model.strokeColor,
    DefaultTheme.shapeStrokeColor,
    true
  );

// Over the shape, in the frame it was drawn in: its box inside half its
// stroke, turned with it.
shapeMarksPainter.paint = (model, ctx, renderer) => {
  if (!takesMarks(model)) return;
  const { elements, outline } = drawnMarks(model);
  if (!elements.length) return;
  const [[w, h], [spanX, spanY]] = [outline.size, outline.span];
  drawMarks(
    ctx,
    { h, w, x: 0, y: 0 },
    { left: -spanX / 2, ppuX: w / spanX, ppuY: h / spanY, top: spanY / 2 },
    elements,
    cardPaper(renderer.getColorScheme()),
    () => renderer.refresh(),
    // Added shapes in the shape's own line (F1).
    { ink: strokeInk(model, renderer), width: model.strokeWidth }
  );
};

/** Makes the shape hold `next`, writing only the marks that changed. A shape
 * comes with its map; one another writer made without it gets it here. */
function writeMarks(model: ShapeElementModel, next: ShapeMark[]) {
  model.surface.store.transact(() => {
    if (!model.marks) model.marks = new Y.Map();
    writeElements(model.marks as Y.Map<ElementEntry<ShapeMark>>, next);
  });
}

/** The outline as graph elements the editor draws under the marks. */
function outlineElements(outline: Outline): GraphElement[] {
  if (outline.kind === 'circle')
    return [
      {
        center: [0, 0],
        id: 'outline',
        radii: [outline.r, outline.r],
        type: 'ellipse',
      },
    ];
  return [
    {
      coords: [...outline.corners, outline.corners[0]],
      id: 'outline',
      type: 'polyline',
    },
  ];
}

/** The marks made on the shape's type, with the centre and corners not
 * stored yet as points ready to use: the centre O and each corner its own
 * letter from A while no other point has it (Epo 2026-12-07: one corner's
 * name taken off or changed moves no other), else the next free name. A
 * corner comes without its dot, as exam figures print vertices; Show dot
 * gives it one (Epo 2026-12-07). */
function editedElements(model: ShapeElementModel, outline: Outline) {
  const shape = markTypeOfModel(model);
  const stored = new Set(markListOf(model).map(({ id }) => id));
  // The board's unnamed stand-ins for ready-made points not stored give way
  // to the named ones.
  const marks = marksToGraph(markListOf(model), shape, outline).filter(
    ({ id }) => stored.has(id) || !isReady(model, id)
  );
  const ready: GraphElement[] = [];
  for (const { at, id } of readyOf(model)) {
    const coords = placeAt(outline, at);
    if (stored.has(id) || !coords) continue;
    const taken = [...marks, ...ready];
    const own =
      at === 'centre'
        ? 'O'
        : typeof at === 'number'
          ? String.fromCharCode(65 + at)
          : null;
    const free =
      own !== null &&
      !taken.some(
        (element) => element.type === 'point' && element.name === own
      );
    ready.push({
      coords,
      ...(typeof at === 'number' && { dotless: true }),
      id,
      name: free ? own : freePointName(taken),
      type: 'point',
    });
  }
  return [...ready, ...marks];
}

// The resize gesture stashes xywh locally. Its preview must not rewrite the
// shared map or feed rounded coordinates into the next drag frame.
const resizePreview = new WeakMap<
  ShapeElementModel,
  { xywh: SerializedXYWH; stored: ShapeMark[]; next: ShapeMark[] }
>();
shapeMarksReach.resize = (model, bound, commit) => {
  if (commit) resizePreview.delete(model);
  if (!takesMarks(model)) return true;
  const shape = markTypeOfModel(model);
  const stored = markListOf(model);
  if (!stored.some((m) => m.shape === shape && m.type === 'point' && m.rule))
    return true;
  const original = Bound.deserialize(model.yMap.get('xywh') as SerializedXYWH);
  if (original.w === bound.w && original.h === bound.h) {
    resizePreview.delete(model);
    return true;
  }
  const outline = outlineOfModel(model, bound.w, bound.h);
  const reach: Vec = [
    outline.span[0] * PLACE_REACH,
    outline.span[1] * PLACE_REACH,
  ];
  const input = [
    outlineElement(shape, outline),
    ...editedElements(model, outline),
  ];
  const after = settle(input, reach);
  if (!feetFit(after, reach)) return false;
  const moved = new Map<string, ShapeMark>();
  for (const [i, point] of after.entries()) {
    if (point === input[i] || point.type !== 'point' || !point.rule) continue;
    if (outsideReach(point.coords, reach)) return false;
    const mark = markOfGraph(point, shape, outline);
    if (mark) moved.set(mark.id, mark);
  }
  const next = stored.map((mark) => moved.get(mark.id) ?? mark);
  if (commit) {
    if (moved.size) writeMarks(model, next);
  } else resizePreview.set(model, { next, stored, xywh: bound.serialize() });
  return true;
};

const tidy = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
/** A corner's number in a ready-made point's id. */
const WHOLE = /^\d+$/;

/** The ids a mark names, its own first. */
function idsOf(mark: ShapeMark) {
  return [
    mark.id,
    ...('points' in mark ? mark.points : []),
    ...('center' in mark && typeof mark.center === 'string'
      ? [mark.center]
      : []),
    ...(mark.type === 'point' && mark.rule ? ruleRefs(mark.rule) : []),
  ];
}

/** Whether `id` is a ready point or outline of a type other than `shape`:
 * what a tool step begun before the shape's marks changed type (a type
 * picked in the toolbar) stands on. */
function ofOtherType(id: string, shape: MarkedShape) {
  const cut = id.lastIndexOf('-');
  const [type, rest] = [id.slice(0, cut), id.slice(cut + 1)];
  return (
    type !== shape &&
    isMarkedShape(type) &&
    (rest === 'o' || rest === 'outline' || WHOLE.test(rest))
  );
}

/**
 * The shape after its corners in `moves` (frame coordinates by mark order)
 * were dragged (Epo 2026-12-06, F1): a `polygon` of its own corners, its box
 * refitted round them and turned as before, made `from` the board polygon it
 * was (a polygon keeps its own), and the box its marks are shared on as
 * shares of the new one (`marksFrame`), so each stays where it is on the
 * board with no mark written. While a mark is placed on that box (a free
 * point, a label, a circle) the corners stop where it would leave its
 * bounds; with none, there is no box but the shape's own. `hidden` counts
 * the marks of an earlier life as a `polygon` that stay hidden.
 * Null when the corners would leave no width or height, or cannot move.
 */
export function draggedCorners(
  model: ShapeElementModel,
  moves: ReadonlyMap<number, Vec>
) {
  const outline = outlineOfModel(model);
  if (outline.kind !== 'polygon') return null;
  /** The corners moved `t` of the way, and the box round them. */
  const along = (t: number) => {
    const corners = outline.corners.map((corner, i): Vec => {
      const to = moves.get(i);
      return to
        ? [
            corner[0] + (to[0] - corner[0]) * t,
            corner[1] + (to[1] - corner[1]) * t,
          ]
        : corner;
    });
    const xs = corners.map(([x]) => x);
    const ys = corners.map(([, y]) => y);
    const [minX, maxX, minY, maxY] = [
      Math.min(...xs),
      Math.max(...xs),
      Math.min(...ys),
      Math.max(...ys),
    ];
    // The frame's middle moves to the corners' (a polygon's unit is a pixel).
    return {
      by: [(minX + maxX) / 2, (minY + maxY) / 2] as Vec,
      corners,
      maxY,
      minX,
      size: [maxX - minX, maxY - minY] as Vec,
    };
  };
  const whole = along(1);
  if (whole.size[0] < 1 || whole.size[1] < 1) return null;
  const type = markTypeOfModel(model);
  const list = markListOf(model);
  const { middle, span } = outline.base;
  /** The marks' box as shares of a box `size` wide whose middle is `by`
   * from the old one's. */
  const frameOn = ({ by, size }: { by: Vec; size: Vec }): MarksFrame => [
    (middle[0] - by[0]) / size[0],
    (middle[1] - by[1]) / size[1],
    span[0] / size[0],
    span[1] / size[1],
  ];
  const placed = list.some(
    (mark) =>
      mark.shape === type &&
      (mark.type === 'text' ||
        mark.type === 'circle' ||
        (mark.type === 'point' && Array.isArray(mark.at)))
  );
  const fits = (at: { by: Vec; size: Vec }) =>
    at.size[0] >= 1 &&
    at.size[1] >= 1 &&
    (!placed || isMarksFrame(frameOn(at)));
  let t = 1;
  if (!fits(whole)) {
    let low = 0;
    for (let i = 0; i < 20; i++) {
      const mid = (low + t) / 2;
      if (fits(along(mid))) low = mid;
      else t = mid;
    }
    t = low;
  }
  if (!t) return null;
  const moved = t === 1 ? whole : along(t);
  const { by, corners, minX, maxY, size } = moved;
  const [x, y, w, h] = model.deserializedXYWH;
  const turn = (model.rotate * Math.PI) / 180;
  const [dx, dy] = [by[0], -by[1]];
  const centre: Vec = [
    x + w / 2 + dx * Math.cos(turn) - dy * Math.sin(turn),
    y + h / 2 + dx * Math.sin(turn) + dy * Math.cos(turn),
  ];
  const inset = Math.max(model.strokeWidth, 0);
  const [nw, nh] = [size[0] + inset, size[1] + inset];
  const xywh =
    `[${tidy(centre[0] - nw / 2)},${tidy(centre[1] - nh / 2)},${tidy(nw)},${tidy(nh)}]` as SerializedXYWH;
  const fractions = corners.map(([cx, cy]): [number, number] => [
    tidy((cx - minX) / size[0]),
    tidy((maxY - cy) / size[1]),
  ]);
  return {
    corners: fractions,
    from: type === 'polygon' ? undefined : type,
    hidden:
      shapeOf(model) === 'polygon'
        ? 0
        : list.filter((mark) => mark.shape === 'polygon').length,
    marksFrame: placed ? (frameOn(moved).map(tidy) as MarksFrame) : undefined,
    xywh,
  };
}

/** The shape whose figure is open, and the type its marks are made on, as
 * the editor last heard it: a type picked in the toolbar changes it. */
type Held = { markType: MarkedShape; model: ShapeElementModel };

/**
 * The shape's marks as a figure the graph editor edits, as a plane's elements
 * are (`planeBinding`): what one task writes is one undo step. Points come to
 * it in the shape's frame and go back as places on it; a construction
 * standing on a ready-made point stores that point too; a ready corner moved
 * makes the shape a polygon of its own corners once the step's other writes
 * are in, joining them or as a step of its own, never an older one. `moved`
 * hears each change of the shape: the editor's camera follows the frame's
 * middle through a refit.
 */
export function shapeBinding(
  gfx: GfxController,
  held: Held,
  editing: ShapeEditing,
  write: (change: () => void, join?: boolean) => void
): FigureBinding & {
  flush(): void;
  keep(id: string): void;
  moved(): void;
} {
  const { model } = held;
  let seen: unknown[] | null = null;
  let figure: BoundFigure | null = null;
  const listeners = new Set<() => void>();
  const live = () => Boolean(gfx.getElementById(model.id)) && takesMarks(model);
  const marks = () => markListOf(model);
  const shown = () =>
    figure?.block.type === 'graph' ? figure.block.elements : [];
  const none = (what: string) => () => {
    throw new Error(`A shape's marks have no ${what}`);
  };
  /** The editor reads the figure again, as stored: a corner it moved that
   * was not written goes back. */
  const reread = () => {
    figure = null;
    for (const listener of listeners) listener();
  };

  /** What this task writes, one step: the corners it dragged, the marks it
   * added, those it dropped as begun on the shape's earlier type, and
   * whether it joins the step before (a run of arrow presses). It ends in a
   * microtask queued before its first write's, so its corners join it. */
  type Step = {
    added: Set<string>;
    join: boolean;
    moves: Map<number, Vec>;
    stale: Set<string>;
  };
  let step: Step | null = null;
  const stepNow = (join: boolean) => {
    if (step) return step;
    queueMicrotask(endStep);
    step = { added: new Set(), join, moves: new Map(), stale: new Set() };
    return step;
  };
  const endStep = () => {
    const now = step;
    step = null;
    if (now?.moves.size) moveCorners(now.moves, now.join);
  };
  /** While this tab's own refit is written: the camera follows it. */
  let refitting = false;
  /** The corners dragged in a step, written once every mark in it is in,
   * against the frame they were drawn in. */
  const moveCorners = (moves: ReadonlyMap<number, Vec>, join: boolean) => {
    if (!live()) return;
    const next = draggedCorners(model, moves);
    if (!next) {
      reread();
      return;
    }
    refitting = true;
    try {
      write(
        () =>
          // Every field on each drag, `from` too: an Undo of an earlier
          // drag here then leaves a peer's later one whole.
          gfx.surface?.updateElement(model.id, {
            corners: next.corners,
            from: next.from,
            marksFrame: next.marksFrame,
            shapeType: 'polygon',
            xywh: next.xywh,
          }),
        join
      );
    } finally {
      refitting = false;
    }
    if (next.hidden)
      userToast({
        title: m.drawing_board_shape_marks_hidden({ count: next.hidden }),
      });
  };

  /** The frame as last heard. */
  let last = frameOf(model);

  return {
    addChartItem: none('chart'),
    deleteElement: (id) => {
      if (!marks().some((mark) => mark.id === id)) return;
      stepNow(false);
      write(() =>
        writeMarks(
          model,
          marks().filter((mark) => mark.id !== id)
        )
      );
    },
    /** Writes the corners still waiting for their step's end: the editor
     * closes before it. */
    flush: endStep,
    /** Stores a ready-made point as it is shown, so the board draws it. */
    keep: (id) => {
      if (!(live() && isReady(model, id)) || isStored(model, id)) return;
      const point = shown().find((each) => each.id === id);
      const mark =
        point && markOfGraph(point, held.markType, outlineOfModel(model));
      if (!mark) return;
      stepNow(false);
      write(() => writeMarks(model, [...marks(), mark]));
    },
    moved: () => {
      if (!live()) return;
      const now = frameOf(model);
      // A refit (a corner drag here or a peer's, its Undo or Redo) moves the
      // frame's middle under the figure, so the camera follows it; a move or
      // resize of the shape leaves the figure where it is in its frame.
      if (
        refitting ||
        now.shapeType !== last.shapeType ||
        now.corners !== last.corners
      ) {
        const by = shiftOf(last, now);
        if (by[0] || by[1]) editing.shifted?.(by);
      }
      last = now;
    },
    read: () => {
      if (!live()) return null;
      const now = [
        marks(),
        model.xywh,
        model.strokeWidth,
        model.shapeType,
        model.corners,
        model.from,
        model.marksFrame,
      ];
      if (!(figure && seen?.every((value, i) => value === now[i]))) {
        seen = now;
        const outline = outlineOfModel(model);
        const [w, h] = outline.span;
        // The editor draws the outline as it is now, and catches on it.
        editing.outline = outlineElements(outline);
        editing.catching = [outlineElement(held.markType, outline)];
        figure = {
          block: {
            board: {
              axis: false,
              bbox: [-w / 2, h / 2, w / 2, -h / 2],
              grid: false,
            },
            elements: editedElements(model, outline),
            height: Math.round(h),
            type: 'graph',
            width: Math.round(w),
          },
          labels: [],
          series: [],
        };
      }
      return figure;
    },
    remove: none('removal'),
    removeChartItem: none('chart'),
    setBoard: none('board'),
    setChartCell: none('chart'),
    setChartName: none('chart'),
    setElement: (element, join = false) => {
      if (!live()) return;
      const taking = stepNow(join);
      const outline = outlineOfModel(model);
      // A ready corner dragged: the shape takes its own corners.
      const corner =
        element.type === 'point' &&
        outline.kind === 'polygon' &&
        readyOf(model).find(({ id }) => id === element.id)?.at;
      if (element.type === 'point' && typeof corner === 'number') {
        const was = placeAt(outline, corner);
        if (
          was &&
          Math.hypot(was[0] - element.coords[0], was[1] - element.coords[1]) >
            1e-6
        ) {
          taking.moves.set(corner, element.coords);
          return;
        }
      }
      const mark = markOfGraph(element, held.markType, outline);
      if (!mark) return;
      // A tool step begun before a type change from the toolbar stands on
      // the old type's ids: it goes, with what it added in this step.
      const ids = idsOf(mark);
      if (
        ids.some((id) => taking.stale.has(id) || ofOtherType(id, held.markType))
      ) {
        taking.stale.add(mark.id);
        const added = new Set(ids.filter((id) => taking.added.has(id)));
        if (added.size)
          write(
            () =>
              writeMarks(
                model,
                marks().filter(({ id }) => !added.has(id))
              ),
            taking.join
          );
        reread();
        return;
      }
      const now = marks();
      const at = now.findIndex((each) => each.id === element.id);
      const next =
        at < 0
          ? [...now, mark]
          : now.map((each, i) => (i === at ? mark : each));
      // A ready-made point a construction stands on is kept with it.
      for (const id of namedPoints(element)) {
        if (next.some((each) => each.id === id)) continue;
        const point = shown().find((each) => each.id === id);
        const kept = point && markOfGraph(point, held.markType, outline);
        if (kept && isReady(model, id)) next.push(kept);
      }
      const count = (list: ShapeMark[]) =>
        list.filter((each) => each.shape === held.markType).length;
      // The editor refuses past its cap first; this holds what it misses.
      if (count(next) > SHAPE_MARKS_MAX && count(next) > count(now)) {
        userToast({
          title: m.question_ui_graph_elements_max({ max: SHAPE_MARKS_MAX }),
          variant: 'error',
        });
        return;
      }
      if (at < 0) taking.added.add(mark.id);
      write(() => writeMarks(model, next), taking.join);
    },
    setFields: none('fields'),
    subscribe: (listener) => {
      listeners.add(listener);
      const updates = gfx.surface?.elementUpdated.subscribe(({ id }) => {
        if (id === model.id) listener();
      });
      const removed = gfx.surface?.elementRemoved.subscribe(({ id }) => {
        if (id === model.id) listener();
      });
      return () => {
        listeners.delete(listener);
        updates?.unsubscribe();
        removed?.unsubscribe();
      };
    },
  };
}

/** Opens a shape's figure in the page's graph editor, over the board (Epo
 * 2026-12-06, N1, F1): the shape fills most of it, and it closes once the
 * shape goes or takes no marks. Its type may change under it (a dragged
 * corner, its Undo, the toolbar), and it edits the marks made on its
 * `markTypeOf`. */
export function openShapeMarks(gfx: GfxController, model: ShapeElementModel) {
  if (!marksOpenOn(model)) return;
  const opener = planeOpenerOf(gfx);
  if (!opener) throw new Error('This board has no page to edit its shapes on');
  const renderer = (gfx.surfaceComponent as SurfaceBlockComponent | null)
    ?.renderer;
  if (!renderer) throw new Error('This board has no renderer');
  const held: Held = { markType: markTypeOfModel(model), model };
  let dismiss = () => undefined as void;
  const root = document.createElement('div');
  root.className = 'capy-graph-editor';
  root.addEventListener('keydown', (event) => event.stopPropagation());
  const session = boardEditorSession(
    gfx,
    model.id,
    () => {
      root.remove();
      gone.unsubscribe();
      left?.unsubscribe();
    },
    () => dismiss()
  );
  if (!session) return;
  session.board.append(root);
  const outline = outlineOfModel(model);
  const editing: ShapeEditing = {
    catching: [outlineElement(held.markType, outline)],
    hold: {
      // A ready-made point not stored has nothing to erase.
      fixed: (id) => isReady(model, id) && !isStored(model, id),
      keep: (id) => binding.keep(id),
      outline: () => editing.catching,
      own: (id) => isReady(model, id),
      reach: () => {
        const [w, h] = outlineOfModel(model).span;
        return [w * PLACE_REACH, h * PLACE_REACH];
      },
      // A circle's centre stays where it is; a corner drags (F1).
      still: (id) => held.markType === 'ellipse' && isReady(model, id),
      tools: SHAPE_TOOLS,
    },
    outline: outlineElements(outline),
    // The outline and added shapes in the shape's own line, as wide on
    // screen as on the board at 100%, as the other marks are (Epo
    // 2026-12-07): not grown with the editor's zoom.
    stroke: {
      ink: strokeInk(model, renderer as CanvasRenderer),
      width: model.strokeWidth,
    },
  };
  const binding = shapeBinding(gfx, held, editing, session.write);
  const [w, h] = outline.span;
  const room = session.board.getBoundingClientRect();
  const ppu = Math.min(
    Math.max(Math.min((room.width * 0.6) / w, (room.height * 0.55) / h), 0.2),
    8
  );
  // Gone or no longer a shape that takes marks: the editor closes; else its
  // camera follows the frame.
  const gone = gfx.surface?.elementRemoved.subscribe(({ id }) => {
    if (id === model.id) dismiss();
  }) ?? { unsubscribe: () => undefined };
  const left = gfx.surface?.elementUpdated.subscribe(({ id }) => {
    if (id !== model.id) return;
    if (!(gfx.getElementById(model.id) && takesMarks(model))) {
      dismiss();
      return;
    }
    held.markType = markTypeOfModel(model);
    binding.moved();
  });
  let closed = false;
  dismiss = opener.open({
    binding,
    camera: { centre: [0, 0], ppu },
    close: () => {
      if (closed) return;
      closed = true;
      // A corner released in this frame is written while the steps are
      // still the editor's.
      binding.flush();
      session.close();
    },
    drawn: serverDrawnBoard(gfx.std),
    history: session.history,
    list: false,
    measures: opener.measures,
    root,
    shape: editing,
  });
}
