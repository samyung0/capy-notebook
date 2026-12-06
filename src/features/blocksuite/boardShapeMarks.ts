/* A canvas shape's marks on the board (Epo 2026-12-06, N1): drawn over the
 * shape and under its text by BlockSuite's shape renderer (vendored local
 * change 86), and edited in the page's graph editor over the board, as a
 * plane card is (R1), with the shape's outline under the marks and its points
 * held on it. The model is shapeMarks.ts. */
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import type { ShapeElementModel } from '@blocksuite/affine/model';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import * as Y from 'yjs';
import { drawMarks } from '@/features/graph/draw';
import {
  type ElementEntry,
  isElementEntry,
  readElements,
  writeElements,
} from '@/features/graph/keyed';
import { namedPoints } from '@/features/graph/marks';
import type { GraphElement, Vec } from '@/features/graph/model';
import type { ShapeEditing } from '@/features/graph/planeEditing';
import { freePointName } from '@/features/graph/tools';
import type {
  BoundFigure,
  FigureBinding,
} from '@/features/questions/figureBinding';
import { cardPaper } from './boardData';
import { boardEditorSession } from './boardEditorShell';
import { planeOpenerOf } from './boardPlaneEditor';
import {
  type MarkedShape,
  markOfGraph,
  marksToGraph,
  nearestPlace,
  type Outline,
  outlineOf,
  placeAt,
  readyPlaces,
  SHAPE_MARKS_MAX,
  type ShapeMark,
  shapeTools,
  takesMarks,
} from './shapeMarks';

/** The marks in order, read once per change to them. */
const lists = new WeakMap<
  ShapeElementModel,
  { list: ShapeMark[]; seen: number }
>();
export function markListOf(model: ShapeElementModel): ShapeMark[] {
  const known = lists.get(model);
  if (known?.seen === model.marksSeen) return known.list;
  const entries: [string, ElementEntry<ShapeMark>][] = [];
  for (const [id, value] of model.marks?.entries() ?? [])
    if (isElementEntry(value, id))
      entries.push([id, value as ElementEntry<ShapeMark>]);
  const list = readElements(entries);
  lists.set(model, { list, seen: model.marksSeen });
  return list;
}

/** The outline of a shape that takes marks, as BlockSuite draws it now. */
const outlineOfModel = (model: ShapeElementModel) => {
  const [, , w, h] = model.deserializedXYWH;
  return outlineOf({
    h,
    shapeType: model.shapeType as MarkedShape,
    strokeWidth: model.strokeWidth,
    w,
  });
};

/** What a shape's marks draw as, kept while nothing they are drawn from
 * changes: the board draws every frame of a pan. */
const drawn = new WeakMap<
  ShapeElementModel,
  { elements: GraphElement[]; from: unknown[]; outline: Outline }
>();
function drawnMarks(model: ShapeElementModel) {
  const from = [
    markListOf(model),
    model.xywh,
    model.strokeWidth,
    model.shapeType,
  ];
  const known = drawn.get(model);
  if (known?.from.every((value, i) => value === from[i])) return known;
  const outline = outlineOfModel(model);
  const next = {
    elements: marksToGraph(
      markListOf(model),
      model.shapeType as MarkedShape,
      outline
    ),
    from,
    outline,
  };
  drawn.set(model, next);
  return next;
}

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
    () => renderer.refresh()
  );
};

/** Makes the shape hold `next`, writing only the marks that changed; its
 * first mark brings the map they are kept in. */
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
  const shape = model.shapeType as MarkedShape;
  const marks = marksToGraph(markListOf(model), shape, outline);
  const stored = new Set(marks.map(({ id }) => id));
  const ready: GraphElement[] = [];
  for (const { at, id } of readyPlaces(shape)) {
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

/**
 * The shape's marks as a figure the graph editor edits, as a plane's elements
 * are (`planeBinding`): what one task writes is one undo step. Points come to
 * it on the outline and go back as places on it; a construction standing on
 * a ready-made point stores that point too.
 */
function shapeBinding(
  gfx: GfxController,
  model: ShapeElementModel,
  shapeType: MarkedShape,
  editing: ShapeEditing,
  write: (change: () => void) => void
): FigureBinding {
  let seen: unknown[] | null = null;
  let figure: BoundFigure | null = null;
  const live = () =>
    Boolean(gfx.getElementById(model.id)) &&
    model.shapeType === shapeType &&
    takesMarks(model);
  const marks = () => markListOf(model);
  const shown = () =>
    figure?.block.type === 'graph' ? figure.block.elements : [];
  const none = (what: string) => () => {
    throw new Error(`A shape's marks have no ${what}`);
  };
  return {
    addChartItem: none('chart'),
    deleteElement: (id) => {
      if (!marks().some((mark) => mark.id === id)) return;
      write(() =>
        writeMarks(
          model,
          marks().filter((mark) => mark.id !== id)
        )
      );
    },
    read: () => {
      if (!live()) return null;
      const now = [marks(), model.xywh, model.strokeWidth];
      if (!(figure && seen?.every((value, i) => value === now[i]))) {
        seen = now;
        const outline = outlineOfModel(model);
        const [w, h] = outline.span;
        // The editor draws the outline as it is now.
        editing.outline = outlineElements(outline);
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
    setElement: (element) => {
      if (!live()) return;
      const outline = outlineOfModel(model);
      const mark = markOfGraph(element, shapeType, outline);
      if (!mark) return;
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
        const kept = point && markOfGraph(point, shapeType, outline);
        if (kept && readyPlaces(shapeType).some((ready) => ready.id === id))
          next.push(kept);
      }
      const held = next.filter((each) => each.shape === shapeType).length;
      if (held > SHAPE_MARKS_MAX && held > now.length) return;
      write(() => writeMarks(model, next));
    },
    setFields: none('fields'),
    subscribe: (listener) => {
      const updates = gfx.surface?.elementUpdated.subscribe(({ id }) => {
        if (id === model.id) listener();
      });
      const removed = gfx.surface?.elementRemoved.subscribe(({ id }) => {
        if (id === model.id) listener();
      });
      return () => {
        updates?.unsubscribe();
        removed?.unsubscribe();
      };
    },
  };
}

/** Opens a shape's marks in the page's graph editor, over the board (Epo
 * 2026-12-06, N1): the shape fills most of it, and it closes once the shape
 * goes or changes type. */
export function openShapeMarks(gfx: GfxController, model: ShapeElementModel) {
  if (!takesMarks(model)) return;
  const opener = planeOpenerOf(gfx);
  if (!opener) throw new Error('This board has no page to edit its shapes on');
  const shapeType = model.shapeType as MarkedShape;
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
    hold: {
      // A centre or corner stays where it is; any other point slides round
      // the outline as it is now.
      pin: (coords: Vec, id: string | null) => {
        const now = outlineOfModel(model);
        const ready = readyPlaces(shapeType).find((each) => each.id === id);
        return placeAt(now, ready?.at ?? nearestPlace(now, coords)) ?? coords;
      },
      tools: shapeTools(shapeType),
    },
    outline: outlineElements(outline),
  };
  const [w, h] = outline.span;
  const room = session.board.getBoundingClientRect();
  const ppu = Math.min(
    Math.max(Math.min((room.width * 0.6) / w, (room.height * 0.55) / h), 0.2),
    8
  );
  // Gone or no longer a shape that takes marks: the editor closes.
  const check = () => {
    if (
      !gfx.getElementById(model.id) ||
      model.shapeType !== shapeType ||
      !takesMarks(model)
    )
      dismiss();
  };
  const gone = gfx.surface?.elementRemoved.subscribe(({ id }) => {
    if (id === model.id) dismiss();
  }) ?? { unsubscribe: () => undefined };
  const left = gfx.surface?.elementUpdated.subscribe(({ id }) => {
    if (id === model.id) check();
  });
  let closed = false;
  dismiss = opener.open({
    binding: shapeBinding(gfx, model, shapeType, editing, session.write),
    blank: true,
    camera: { centre: [0, 0], ppu },
    close: () => {
      if (closed) return;
      closed = true;
      session.close();
    },
    history: session.history,
    list: false,
    measures: opener.measures,
    root,
    shape: editing,
  });
}
