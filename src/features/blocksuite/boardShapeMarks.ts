/* A canvas shape's figure on the board (Epo 2026-12-06, N1, F1): drawn over
 * the shape and under its text by BlockSuite's shape renderer (vendored local
 * change 86), its reach part of the shape's own (local change 88), and edited
 * in the page's graph editor over the board, as a plane card is (R1), with
 * the shape's outline under the marks catching points. A dragged corner makes
 * the shape a `polygon` of its own corners (local change 87). The model is
 * shapeMarks.ts. */
import type {
  CanvasRenderer,
  SurfaceBlockComponent,
} from '@blocksuite/affine/blocks/surface';
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import type { SerializedXYWH } from '@blocksuite/affine/global/gfx';
import {
  DefaultTheme,
  MindmapElementModel,
  type ShapeElementModel,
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
  type PointRule,
  type Vec,
} from '@/features/graph/model';
import type { ShapeEditing } from '@/features/graph/planeEditing';
import { freePointName } from '@/features/graph/tools';
import type { View } from '@/features/graph/view';
import type {
  BoundFigure,
  FigureBinding,
} from '@/features/questions/figureBinding';
import { m } from '@/i18n';
import { cardPaper } from './boardData';
import { boardEditorSession } from './boardEditorShell';
import { planeOpenerOf } from './boardPlaneEditor';
import {
  isMarkedShape,
  type MarkedShape,
  markCorners,
  markOfGraph,
  marksBox,
  marksToGraph,
  type Outline,
  outlineElement,
  outlineId,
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

/** The shape's type as its marks take it, and its corners in mark order. */
const shapeOf = (model: ShapeElementModel) => model.shapeType as MarkedShape;
const cornersOf = (model: ShapeElementModel) =>
  markCorners(shapeOf(model), model.corners);
/** The shape's ready-made points: its centre or corners. */
const readyOf = (model: ShapeElementModel) =>
  readyPlaces(shapeOf(model), cornersOf(model).length);
/** Whether `id` is one of the shape's ready-made points. */
const isReady = (model: ShapeElementModel, id: string) =>
  readyOf(model).some((ready) => ready.id === id);
/** Whether a mark with this id is stored on the shape. */
const isStored = (model: ShapeElementModel, id: string) =>
  markListOf(model).some((mark) => mark.id === id);

/** The outline of a shape that takes marks, as BlockSuite draws it now. */
const outlineOfModel = (model: ShapeElementModel) => {
  const [, , w, h] = model.deserializedXYWH;
  return outlineOf({
    corners: model.corners,
    h,
    shapeType: shapeOf(model),
    strokeWidth: model.strokeWidth,
    w,
  });
};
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
  const from = [
    markListOf(model),
    model.xywh,
    model.strokeWidth,
    model.shapeType,
    model.corners,
  ];
  const known = drawn.get(model);
  if (known?.from.every((value, i) => value === from[i])) return known;
  const outline = outlineOfModel(model);
  const next: Drawn = {
    elements: marksToGraph(markListOf(model), shapeOf(model), outline),
    extent: undefined,
    from,
    outline,
  };
  drawn.set(model, next);
  return next;
}

// The figure reaches as far as its marks (local change 88): their box in
// board units from the shape's top left, unrotated.
shapeMarksPainter.extent = (model) => {
  if (!takesMarks(model)) return null;
  const known = drawnMarks(model);
  if (known.extent !== undefined) return known.extent;
  const box = marksBox(known.elements);
  const [kx, ky] = scaleOf(known.outline);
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

// A press on a mark takes the shape (local change 88), not one on the empty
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
    const near =
      reach +
      (element.type === 'point'
        ? DOT_RADIUS + (element.name ? NAME_ROOM : 0)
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
 * stored yet as points ready to use: the centre O, the corners named in turn
 * from A, as no stored point is named. */
function editedElements(model: ShapeElementModel, outline: Outline) {
  const shape = shapeOf(model);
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
    const free = !taken.some(
      (element) => element.type === 'point' && element.name === 'O'
    );
    ready.push({
      coords,
      id,
      name: at === 'centre' && free ? 'O' : freePointName(taken),
      type: 'point',
    });
  }
  return [...ready, ...marks];
}

const tidy = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
/** A corner's number in a ready-made point's id. */
const WHOLE = /^\d+$/;

/** A mark with the ids it names renamed. */
function renamed(mark: ShapeMark, rename: (id: string) => string): ShapeMark {
  const ruled = (rule: PointRule): PointRule =>
    rule.kind === 'on'
      ? { ...rule, of: rename(rule.of) }
      : rule.kind === 'cross'
        ? { ...rule, of: [rename(rule.of[0]), rename(rule.of[1])] }
        : rule.kind === 'touch'
          ? { ...rule, from: rename(rule.from), of: rename(rule.of) }
          : rule.kind === 'equal'
            ? {
                ...rule,
                from: rename(rule.from),
                of: [rename(rule.of[0]), rename(rule.of[1])],
              }
            : {
                ...rule,
                at: rename(rule.at),
                from: rename(rule.from),
                of: rename(rule.of),
              };
  const next = { ...mark, id: rename(mark.id) } as ShapeMark;
  if ('points' in next)
    (next as { points: string[] }).points = next.points.map(rename);
  if ('center' in next && typeof next.center === 'string')
    (next as { center: string }).center = rename(next.center);
  if (next.type === 'point' && next.rule) next.rule = ruled(next.rule);
  return next;
}

/** The ids a mark names, its own first. */
function idsOf(mark: ShapeMark) {
  const ids: string[] = [];
  renamed(mark, (id) => {
    ids.push(id);
    return id;
  });
  return ids;
}

/** Whether `id` is a ready point or outline of a type other than `shape`:
 * what a tool step begun before the shape changed type stands on. */
function ofOtherType(id: string, shape: MarkedShape) {
  const cut = id.lastIndexOf('-');
  const [type, rest] = [id.slice(0, cut), id.slice(cut + 1)];
  return (
    type !== shape &&
    isMarkedShape(type) &&
    (rest === 'o' || rest === 'outline' || WHOLE.test(rest))
  );
}

/** A ready point's id on the shape as it is now: a corner of the type it
 * had (a board polygon's `rect-1`) is the polygon's, by index (F1). */
function currentId(model: ShapeElementModel, id: string) {
  const shape = shapeOf(model);
  if (!ofOtherType(id, shape)) return id;
  const next = `${shape}-${id.slice(id.lastIndexOf('-') + 1)}`;
  return isReady(model, next) ? next : id;
}

/** A share of a box `old` frame units wide or high, for a box `size` units
 * wide or high whose middle is `by` from the old one's: the same place. */
const reshared = ([sx, sy]: Vec, old: Vec, by: Vec, size: Vec): Vec => [
  (sx * old[0] - by[0]) / size[0],
  (sy * old[1] - by[1]) / size[1],
];

/**
 * Marks made on `from` as marks on the `polygon` it became, its box `old`
 * frame units become `size` with its middle moved by `by` (a polygon's unit
 * is a pixel): a board polygon's ready corners and outline take the
 * polygon's ids, corners by index; what sits by the box keeps its place on
 * the board, within reach of it, and a circle its size.
 */
function ontoPolygon(from: MarkedShape, old: Vec, by: Vec, size: Vec) {
  const rename = (id: string) => {
    if (id === outlineId(from)) return outlineId('polygon');
    const corner = id.startsWith(`${from}-`) ? id.slice(from.length + 1) : '';
    return WHOLE.test(corner) ? `polygon-${corner}` : id;
  };
  const place = (at: Vec) =>
    reshared(at, old, by, size).map((value) =>
      tidy(Math.max(-PLACE_REACH, Math.min(PLACE_REACH, value)))
    ) as Vec;
  const mean = ([a, b]: Vec) => (a + b) / 2;
  return (mark: ShapeMark): ShapeMark => {
    const next = { ...renamed(mark, rename), shape: 'polygon' } as ShapeMark;
    if (next.type === 'point' && Array.isArray(next.at))
      return { ...next, at: place(next.at) };
    if (next.type === 'text') return { ...next, coords: place(next.coords) };
    if (next.type === 'circle')
      return { ...next, radius: tidy((next.radius * mean(old)) / mean(size)) };
    return next;
  };
}

/**
 * The marks an earlier polygon life left on a shape that still fit it as a
 * polygon of `count` corners, beside the marks moved onto it (`taken` ids),
 * up to `room` of them, in order: a point along the outline within its sides,
 * nothing standing on a corner it lacks or on a mark that does not fit. One
 * with the id of a moved mark (a ready corner both kept) gives way to it.
 */
function stillFitting(
  marks: readonly ShapeMark[],
  count: number,
  taken: ReadonlySet<string>,
  room: number
) {
  const corner = (id: string) => {
    const n = id.startsWith('polygon-') ? id.slice('polygon-'.length) : '';
    return WHOLE.test(n) ? Number(n) : -1;
  };
  /** Those of `list` that fit while what they stand on stays: ids that go
   * are added to `gone`. */
  const standing = (list: readonly ShapeMark[], gone: Set<string>) => {
    let kept = list;
    for (;;) {
      const next = kept.filter((mark) => {
        const [own, ...named] = idsOf(mark);
        return (
          !(taken.has(own) || gone.has(own)) &&
          corner(own) < count &&
          !(
            mark.type === 'point' &&
            typeof mark.at === 'number' &&
            mark.at >= count
          ) &&
          named.every((id) => corner(id) < count && !gone.has(id))
        );
      });
      for (const mark of kept)
        if (!(next.includes(mark) || taken.has(mark.id))) gone.add(mark.id);
      if (next.length === kept.length) return next;
      kept = next;
    }
  };
  const gone = new Set<string>();
  const fit = standing(marks, gone);
  if (fit.length <= room) return fit;
  // Past the room, the last go, and what stands on them.
  const keep = Math.max(room, 0);
  for (const mark of fit.slice(keep)) gone.add(mark.id);
  return standing(fit.slice(0, keep), gone);
}

/**
 * The shape after its corners in `moves` (frame coordinates by mark order)
 * were dragged (Epo 2026-12-06, F1): a `polygon` of its own corners, its box
 * refitted round them and turned as before, its marks moved to the polygon
 * type, each staying where it is on the board. The corners stop on the way
 * where a free point or label would leave its reach of the box. A board
 * polygon's marks were made on its type, so its ready corners and outline
 * take the polygon's ids; marks an earlier polygon life left on the type stay
 * where they still fit, and `dropped` counts those that do not. Null when the
 * corners would leave no width or height, or cannot move at all.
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
  const from = shapeOf(model);
  const old = outline.span;
  const list = markListOf(model);
  const shares = list.flatMap((mark) =>
    mark.shape === from
      ? mark.type === 'point' && Array.isArray(mark.at)
        ? [mark.at]
        : mark.type === 'text'
          ? [mark.coords]
          : []
      : []
  );
  const fits = ({ by, size }: { by: Vec; size: Vec }) =>
    size[0] >= 1 &&
    size[1] >= 1 &&
    shares.every((share) =>
      reshared(share, old, by, size).every(
        (value) => Math.abs(value) <= PLACE_REACH
      )
    );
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
  const { by, corners, minX, maxY, size } = t === 1 ? whole : along(t);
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
  const move = ontoPolygon(from, old, by, size);
  const moved = new Map(
    list.flatMap((mark) => (mark.shape === from ? [[mark, move(mark)]] : []))
  );
  const left =
    from === 'polygon' ? [] : list.filter((mark) => mark.shape === 'polygon');
  const kept = new Set(
    stillFitting(
      left,
      corners.length,
      new Set([...moved.values()].map(({ id }) => id)),
      SHAPE_MARKS_MAX - moved.size
    )
  );
  const marks = list.flatMap((mark): ShapeMark[] => {
    const next = moved.get(mark);
    if (next) return [next];
    return mark.shape !== 'polygon' || from === 'polygon' || kept.has(mark)
      ? [mark]
      : [];
  });
  return {
    corners: fractions,
    dropped: left.length - kept.size,
    marks,
    xywh,
  };
}

/** Where a shape's figure stands while its editor is open: its type changes
 * as a corner is first dragged (F1). */
type Held = { model: ShapeElementModel; shapeType: MarkedShape };

/**
 * The shape's marks as a figure the graph editor edits, as a plane's elements
 * are (`planeBinding`): what one task writes is one undo step. Points come to
 * it in the shape's frame and go back as places on it; a construction
 * standing on a ready-made point stores that point too; a ready corner moved
 * makes the shape a polygon of its own corners once the step's other writes
 * are in, joining them or as a step of its own, never an older one. `moved`
 * hears each change of the shape (`local` when this tab made it): the
 * editor's camera follows the frame's middle, and marks a peer made on the
 * type the shape had before it became a polygon here come across to it.
 */
export function shapeBinding(
  gfx: GfxController,
  held: Held,
  editing: ShapeEditing,
  write: (change: () => void, join?: boolean) => void
): FigureBinding & {
  flush(): void;
  keep(id: string): void;
  moved(local: boolean): void;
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
    held.shapeType = 'polygon';
    refitting = true;
    try {
      write(() => {
        model.surface.store.transact(() => {
          gfx.surface?.updateElement(model.id, {
            corners: next.corners,
            shapeType: 'polygon',
            xywh: next.xywh,
          });
          writeMarks(model, next.marks);
        });
      }, join);
    } finally {
      refitting = false;
    }
    if (next.dropped)
      userToast({
        title: m.drawing_board_shape_marks_dropped(),
        variant: 'warning',
      });
  };

  /** The frame as last heard, and since the shape became a `polygon` from a
   * board polygon: that type and its frame then. */
  let last = frameOf(model);
  let carry: { frame: Frame; from: MarkedShape } | null = null;
  /** A peer's marks made on the type the shape had, which reached it after
   * it became a polygon, come across as the conversion took the rest: their
   * corners by index, their free points and labels re-shared (they may shift
   * a little, as the peer drew them against the old box). A ready corner
   * both kept is one entry, the peer's fields over the one there. Outside
   * the undo history: no one's step, and Undo never hides them again. */
  const carryLate = () => {
    const now = carry;
    if (!(now && live() && shapeOf(model) === 'polygon')) return;
    const list = marks();
    if (!list.some(({ shape }) => shape === now.from)) return;
    const frame = frameOf(model);
    const move = ontoPolygon(
      now.from,
      now.frame.outline.span,
      shiftOf(now.frame, frame),
      frame.outline.span
    );
    const moved = new Map(
      list.flatMap((mark) =>
        mark.shape === now.from ? [[mark, move(mark)] as const] : []
      )
    );
    const there = new Set(
      list.flatMap(({ id, shape }) => (shape === 'polygon' ? [id] : []))
    );
    const onto = new Map(
      [...moved.values()].flatMap((mark) =>
        there.has(mark.id) ? [[mark.id, mark] as const] : []
      )
    );
    const next = list.flatMap((mark): ShapeMark[] => {
      const carried = moved.get(mark);
      if (carried) return there.has(carried.id) ? [] : [carried];
      const late = mark.shape === 'polygon' && onto.get(mark.id);
      return [late ? ({ ...mark, ...late } as ShapeMark) : mark];
    });
    model.surface.store.withoutTransact(() => writeMarks(model, next));
  };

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
        point && markOfGraph(point, held.shapeType, outlineOfModel(model));
      if (!mark) return;
      stepNow(false);
      write(() => writeMarks(model, [...marks(), mark]));
    },
    moved: (local) => {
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
      if (now.shapeType !== last.shapeType)
        carry =
          now.shapeType === 'polygon' && last.shapeType !== 'ellipse'
            ? { frame: last, from: last.shapeType }
            : null;
      last = now;
      if (!local && carry) queueMicrotask(carryLate);
    },
    read: () => {
      if (!live()) return null;
      const now = [
        marks(),
        model.xywh,
        model.strokeWidth,
        model.shapeType,
        model.corners,
      ];
      if (!(figure && seen?.every((value, i) => value === now[i]))) {
        seen = now;
        const outline = outlineOfModel(model);
        const [w, h] = outline.span;
        // The editor draws the outline as it is now, and catches on it.
        editing.outline = outlineElements(outline);
        editing.catching = [outlineElement(held.shapeType, outline)];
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
      const mark = markOfGraph(element, held.shapeType, outline);
      if (!mark) return;
      // A tool step begun before the shape changed type stands on its old
      // frame: it goes, with what it added in this step.
      const ids = idsOf(mark);
      if (
        ids.some(
          (id) => taking.stale.has(id) || ofOtherType(id, held.shapeType)
        )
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
        const kept = point && markOfGraph(point, held.shapeType, outline);
        if (kept && isReady(model, id)) next.push(kept);
      }
      const count = (list: ShapeMark[]) =>
        list.filter((each) => each.shape === held.shapeType).length;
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
 * corner, its Undo), and it edits the marks made on the type it has. */
export function openShapeMarks(gfx: GfxController, model: ShapeElementModel) {
  if (!marksOpenOn(model)) return;
  const opener = planeOpenerOf(gfx);
  if (!opener) throw new Error('This board has no page to edit its shapes on');
  const renderer = (gfx.surfaceComponent as SurfaceBlockComponent | null)
    ?.renderer;
  if (!renderer) throw new Error('This board has no renderer');
  const held: Held = { model, shapeType: shapeOf(model) };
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
  const [kx] = scaleOf(outline);
  const editing: ShapeEditing = {
    catching: [outlineElement(held.shapeType, outline)],
    hold: {
      current: (id) => currentId(model, id),
      // A ready-made point not stored has nothing to erase.
      fixed: (id) => isReady(model, id) && !isStored(model, id),
      keep: (id) => binding.keep(id),
      outline: () => editing.catching,
      // A circle's centre stays where it is; a corner drags (F1).
      still: (id) => held.shapeType === 'ellipse' && isReady(model, id),
      tools: SHAPE_TOOLS,
    },
    outline: outlineElements(outline),
    // Added shapes in the shape's own line, its width in frame units.
    stroke: {
      ink: strokeInk(model, renderer as CanvasRenderer),
      width: model.strokeWidth / kx,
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
  const left = gfx.surface?.elementUpdated.subscribe(({ id, local }) => {
    if (id !== model.id) return;
    if (!(gfx.getElementById(model.id) && takesMarks(model))) {
      dismiss();
      return;
    }
    held.shapeType = shapeOf(model);
    binding.moved(local);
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
    history: session.history,
    list: false,
    measures: opener.measures,
    root,
    shape: editing,
  });
}
