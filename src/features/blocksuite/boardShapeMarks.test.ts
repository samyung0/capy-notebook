import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import { ShapeElementModel } from '@blocksuite/affine/model';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import type { Store } from '@blocksuite/affine/store';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type ElementEntry, writeElements } from '@/features/graph/keyed';
import type { Vec } from '@/features/graph/model';
import { boardEditorSession } from './boardEditorShell';
import { boardFirstState } from './boardFirstState';
import { draggedCorners, markListOf, shapeBinding } from './boardShapeMarks';
import { unknownStore } from './boardUnknown';
import { openRoomStore } from './roomStore';
import type { MarkedShape, ShapeMark } from './shapeMarks';

/* A shape's marks between two tabs and through Undo (Epo 2026-12-06, N1):
 * the map comes with the shape, a peer's is observed (vendored local change
 * 86), so either tab reads and redraws every mark. */

const stores = new StoreExtensionManager([
  RootStoreExtension,
  SurfaceStoreExtension,
  ShapeStoreExtension,
]);

function tab() {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, boardFirstState(), 'room');
  const { dispose, store } = openRoomStore({
    awareness: new Awareness(doc),
    blobs: { main: new MemoryBlobSource() },
    doc,
    id: 'cv_1',
    storeExtensions: [...stores.get('store'), ...unknownStore('workspace')],
  });
  const surface = store.getModelsByFlavour(
    'affine:surface'
  )[0] as SurfaceBlockModel;
  return { dispose, doc, store, surface };
}

/** Two tabs holding one shape put down: a circle 100 wide at (0, 0), or
 * `props`. */
function twoTabs(
  props: Record<string, unknown> = {
    shapeType: 'ellipse',
    xywh: '[0,0,100,100]',
  }
) {
  const [a, b] = [tab(), tab()];
  const sync = () => {
    Y.applyUpdate(
      b.doc,
      Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)),
      'room'
    );
    Y.applyUpdate(
      a.doc,
      Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)),
      'room'
    );
  };
  const id = a.surface.addElement({ ...props, type: 'shape' });
  sync();
  const shapes = [a, b].map(({ surface }) => {
    const shape = surface.getElementById(id);
    if (!(shape instanceof ShapeElementModel)) throw new Error('no shape');
    return shape;
  });
  const write = (at: 0 | 1, marks: ShapeMark[]) =>
    [a, b][at].store.transact(() =>
      writeElements(shapes[at].marks as Y.Map<ElementEntry<ShapeMark>>, marks)
    );
  return {
    dispose: () => {
      a.dispose();
      b.dispose();
    },
    id,
    shapes,
    stores: [a.store, b.store],
    surfaces: [a.surface, b.surface],
    sync,
    write,
  };
}

const point = (id: string, at: number): ShapeMark => ({
  at,
  id,
  shape: 'ellipse',
  type: 'point',
});

it("reads and redraws a peer's marks, from the first one on", () => {
  const { dispose, id, shapes, surfaces, sync, write } = twoTabs();
  const heard: string[] = [];
  surfaces[1].elementUpdated.subscribe(({ id: updated, props }) =>
    heard.push(...(updated === id ? Object.keys(props) : []))
  );
  write(0, [point('p', 90)]);
  sync();
  expect(heard).toContain('marks');
  expect(markListOf(shapes[1])).toEqual([point('p', 90)]);
  write(0, [point('p', 90), point('q', 0)]);
  sync();
  expect(markListOf(shapes[1])).toEqual([point('p', 90), point('q', 0)]);
  dispose();
});

it("keeps both people's first marks made at once", () => {
  const { dispose, shapes, sync, write } = twoTabs();
  write(0, [point('p', 90)]);
  write(1, [point('q', 0)]);
  sync();
  for (const shape of shapes)
    expect(
      markListOf(shape)
        .map(({ id }) => id)
        .sort()
    ).toEqual(['p', 'q']);
  dispose();
});

it("takes a shape's first mark away on Undo", () => {
  const { dispose, shapes, stores, write } = twoTabs();
  stores[0].captureSync();
  write(0, [point('p', 90)]);
  expect(markListOf(shapes[0])).toHaveLength(1);
  stores[0].undo();
  expect(markListOf(shapes[0])).toEqual([]);
  dispose();
});

/** A square `rect` 100 wide at (0, 0), no stroke, holding `marks`. */
function square(marks: ShapeMark[]) {
  const { dispose, store, surface } = tab();
  const id = surface.addElement({
    shapeType: 'rect',
    strokeWidth: 0,
    type: 'shape',
    xywh: '[0,0,100,100]',
  });
  const shape = surface.getElementById(id);
  if (!(shape instanceof ShapeElementModel)) throw new Error('no shape');
  store.transact(() =>
    writeElements(shape.marks as Y.Map<ElementEntry<ShapeMark>>, marks)
  );
  return { dispose, shape, store, surface };
}

const ids = (shape: ShapeElementModel) => markListOf(shape).map(({ id }) => id);
/** Every microtask run: a step's end, a late mark carried. */
const settled = () => new Promise((resolve) => setTimeout(resolve));

/**
 * The Marks editor's binding on `shape` in a session of the board's own, as
 * `openShapeMarks` opens it: the shape's changes reach `moved`, and the
 * camera's shifts are kept in `shifts`.
 */
function editorOn(
  store: Store,
  surface: SurfaceBlockModel,
  shape: ShapeElementModel
) {
  const board = {
    hasAttribute: () => false,
    removeAttribute: () => undefined,
    setAttribute: () => undefined,
  };
  const gfx = {
    doc: store,
    getElementById: (id: string) => surface.getElementById(id),
    selection: { clear: () => undefined, set: () => undefined },
    std: {
      event: { endClickRun: () => undefined },
      host: { closest: () => board },
    },
    surface,
  } as unknown as GfxController;
  const session = boardEditorSession(gfx, shape.id, () => undefined);
  if (!session) throw new Error('no session');
  const shifts: Vec[] = [];
  const held = { model: shape, shapeType: shape.shapeType as MarkedShape };
  const binding = shapeBinding(
    gfx,
    held,
    {
      catching: [],
      hold: {
        current: (id) => id,
        fixed: () => false,
        keep: () => undefined,
        outline: () => [],
        still: () => false,
        tools: [],
      },
      outline: [],
      shifted: (by) => shifts.push(by),
      stroke: { ink: '#000', width: 1 },
    },
    session.write
  );
  surface.elementUpdated.subscribe(({ id, local }) => {
    if (id !== shape.id) return;
    held.shapeType = shape.shapeType as MarkedShape;
    binding.moved(local);
  });
  binding.read();
  return { binding, session, shifts };
}

it('makes a dragged square a polygon of its own corners, its marks staying put (F1)', () => {
  const { dispose, shape } = square([
    { at: 2, id: 'rect-2', name: 'C', shape: 'rect', type: 'point' },
    // Free, at the box's top middle.
    { at: [0, 0.5], id: 'f', shape: 'rect', type: 'point' },
    { id: 's', points: ['rect-0', 'f'], shape: 'rect', type: 'segment' },
    // Left from an earlier life as a polygon: kept, as it fits four corners.
    { at: [0, 0], id: 'old', shape: 'polygon', type: 'point' },
  ]);
  // Corner 2 (top right, at (50, 50) in the frame) out to (150, 50).
  const next = draggedCorners(shape, new Map([[2, [150, 50]]]));
  expect(next).toMatchObject({
    corners: [
      [0, 1],
      [0.5, 1],
      [1, 0],
      [0, 0],
    ],
    dropped: 0,
    xywh: '[0,0,200,100]',
  });
  expect(next?.marks).toEqual([
    { at: 2, id: 'polygon-2', name: 'C', shape: 'polygon', type: 'point' },
    // Still at (0, 50) in the old frame: (−50, 50) in the new one.
    { at: [-0.25, 0.5], id: 'f', shape: 'polygon', type: 'point' },
    { id: 's', points: ['polygon-0', 'f'], shape: 'polygon', type: 'segment' },
    { at: [0, 0], id: 'old', shape: 'polygon', type: 'point' },
  ]);
  dispose();
});

it("keeps an earlier polygon life's marks that fit the corners, and counts the rest", () => {
  const { dispose, shape } = square([
    { at: 0, id: 'rect-0', name: 'A', shape: 'rect', type: 'point' },
    { at: 2.5, id: 'side', shape: 'polygon', type: 'point' },
    {
      id: 'kept',
      points: ['polygon-1', 'side'],
      shape: 'polygon',
      type: 'segment',
    },
    // A fifth corner and what stands on it, a ready corner moved there too.
    { at: 4.5, id: 'far', shape: 'polygon', type: 'point' },
    {
      id: 'on-far',
      points: ['polygon-0', 'far'],
      shape: 'polygon',
      type: 'segment',
    },
    { at: 0, id: 'polygon-0', name: 'P', shape: 'polygon', type: 'point' },
  ]);
  const next = draggedCorners(shape, new Map([[2, [60, 50]]]));
  expect(next?.dropped).toBe(3);
  expect(next?.marks.map(({ id }) => id)).toEqual([
    'polygon-0',
    'side',
    'kept',
  ]);
  dispose();
});

it('stops a corner where a free point would leave its reach of the box', () => {
  // A point on the right side's middle: two boxes out once the box is 40
  // wide with its middle 30 to the left, short of the left side.
  const { dispose, shape } = square([
    { at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' },
  ]);
  const next = draggedCorners(
    shape,
    new Map<number, Vec>([
      [1, [-30, -50]],
      [2, [-30, 50]],
    ])
  );
  const [x, , w] = JSON.parse(next?.xywh ?? '[]') as number[];
  expect(x).toBe(0);
  expect(w).toBeCloseTo(40, 3);
  const [f] = next?.marks ?? [];
  expect(f.type === 'point' && Array.isArray(f.at) && f.at[0]).toBeCloseTo(
    2,
    4
  );
  dispose();
});

it('undoes a corner drag as its own step, and writes one released as the editor closes', async () => {
  const { dispose, shape, store, surface } = square([]);
  // A step on the board before the editor opens.
  store.captureSync();
  store.transact(() =>
    writeElements(shape.marks as Y.Map<ElementEntry<ShapeMark>>, [
      { at: [0, 0], id: 'e', shape: 'rect', type: 'point' },
    ])
  );
  const { binding, session } = editorOn(store, surface, shape);
  binding.setElement({ coords: [0, 20], id: 'd', type: 'point' });
  await settled();
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  expect(shape.shapeType).toBe('polygon');
  session.history.undo();
  expect(shape.shapeType).toBe('rect');
  expect(ids(shape)).toEqual(['e', 'd']);

  // Released as Done closes the editor, in the same frame.
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  binding.flush();
  session.close();
  expect(shape.shapeType).toBe('polygon');
  store.undo();
  expect(shape.shapeType).toBe('rect');
  expect(ids(shape)).toEqual(['e', 'd']);
  dispose();
});

it('undoes a run of arrow nudges as one step', async () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding, session } = editorOn(store, surface, shape);
  binding.setElement({ coords: [0, 20], id: 'd', type: 'point' });
  await settled();
  binding.setElement({ coords: [1, 20], id: 'd', type: 'point' });
  await settled();
  binding.setElement({ coords: [2, 20], id: 'd', type: 'point' }, true);
  await settled();
  session.history.undo();
  expect(markListOf(shape)).toMatchObject([{ at: [0, 0.2], id: 'd' }]);
  dispose();
});

it("follows the frame's middle with the camera through a refit and its Undo, not a move or resize", async () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding, session, shifts } = editorOn(store, surface, shape);
  // Moved and resized on the board: the figure stays put in its frame.
  surface.updateElement(shape.id, { xywh: '[300,0,100,100]' });
  surface.updateElement(shape.id, { xywh: '[300,0,200,100]' });
  surface.updateElement(shape.id, { xywh: '[0,0,100,100]' });
  expect(shifts).toEqual([]);
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  session.history.undo();
  expect(shifts).toEqual([
    [15, 0],
    [-15, 0],
  ]);
  dispose();
});

it('undoes a run of corner nudges as one step, a press after an Undo as its own', async () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding, session } = editorOn(store, surface, shape);
  binding.setElement({ coords: [0, 20], id: 'd', type: 'point' });
  await settled();
  // Corner B a pixel right, then on as the polygon's, its frame refitted
  // half a pixel on.
  binding.setElement({ coords: [51, -50], id: 'rect-1', type: 'point' });
  await settled();
  binding.setElement(
    { coords: [51.5, -50], id: 'polygon-1', type: 'point' },
    true
  );
  await settled();
  expect(shape.xywh).toBe('[0,0,102,100]');
  session.history.undo();
  expect(shape.shapeType).toBe('rect');
  expect(ids(shape)).toEqual(['d']);
  // A joined press now joins nothing older: its Undo leaves D.
  binding.setElement({ coords: [51, -50], id: 'rect-1', type: 'point' }, true);
  await settled();
  session.history.undo();
  expect(shape.shapeType).toBe('rect');
  expect(ids(shape)).toEqual(['d']);
  dispose();
});

it('reads a corner drag that writes nothing again, so the corner goes back', async () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding } = editorOn(store, surface, shape);
  const before = binding.read();
  let heard = 0;
  binding.subscribe(() => heard++);
  // Both right corners onto the left side: no width left.
  binding.setElement({ coords: [-50, -50], id: 'rect-1', type: 'point' });
  binding.setElement({ coords: [-50, 50], id: 'rect-2', type: 'point' });
  await settled();
  expect(shape.shapeType).toBe('rect');
  expect(heard).toBe(1);
  const after = binding.read();
  expect(after).not.toBe(before);
  expect(after?.block).toEqual(before?.block);
  dispose();
});

it('drops a tool step begun before the shape became a polygon', async () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding } = editorOn(store, surface, shape);
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  // The step's new point, then its segment on the square's old corner.
  binding.setElement({ coords: [0, 10], id: 'f', type: 'point' });
  binding.setElement({ id: 's', points: ['rect-0', 'f'], type: 'segment' });
  await settled();
  expect(ids(shape)).toEqual([]);
  dispose();
});

it("carries a peer's marks made on the square onto the polygon it became", async () => {
  const { dispose, shapes, stores, surfaces, sync, write } = twoTabs({
    shapeType: 'rect',
    strokeWidth: 0,
    xywh: '[0,0,100,100]',
  });
  const { binding, session } = editorOn(stores[0], surfaces[0], shapes[0]);
  // The peer's marks, made as this tab drags corner 1 out by 30.
  write(1, [
    { id: 's', points: ['rect-0', 'rect-2'], shape: 'rect', type: 'segment' },
    { at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' },
  ]);
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  sync();
  await settled();
  expect(markListOf(shapes[0])).toEqual([
    {
      id: 's',
      points: ['polygon-0', 'polygon-2'],
      shape: 'polygon',
      type: 'segment',
    },
    // Still at (50, 0) on the square's frame, 130 wide with its middle 15 on.
    { at: [0.269_231, 0], id: 'f', shape: 'polygon', type: 'point' },
  ]);
  // Outside the undo history: Undo takes the drag.
  session.history.undo();
  expect(shapes[0].shapeType).toBe('rect');
  dispose();
});

it("merges a peer's late edit of a ready corner into the polygon's", async () => {
  const { dispose, shapes, stores, surfaces, sync, write } = twoTabs({
    shapeType: 'rect',
    strokeWidth: 0,
    xywh: '[0,0,100,100]',
  });
  write(0, [{ at: 1, id: 'rect-1', name: 'B', shape: 'rect', type: 'point' }]);
  sync();
  const { binding } = editorOn(stores[0], surfaces[0], shapes[0]);
  // The peer renames B to Q as this tab drags corner 2.
  write(1, [{ at: 1, id: 'rect-1', name: 'Q', shape: 'rect', type: 'point' }]);
  binding.setElement({ coords: [80, 50], id: 'rect-2', type: 'point' });
  await settled();
  sync();
  await settled();
  expect(markListOf(shapes[0])).toEqual([
    { at: 1, id: 'polygon-1', name: 'Q', shape: 'polygon', type: 'point' },
  ]);
  dispose();
});

it("reaches as far as its marks, from the shape's top left (F1)", () => {
  const { dispose, shape } = square([
    { at: [1.5, 0], id: 'f', shape: 'rect', type: 'point' },
  ]);
  // 1.5 boxes right of the middle: 200 from the left edge.
  expect(shapeMarksPainter.extent?.(shape)).toEqual([200, 50, 0, 0]);
  dispose();
});

it('takes a press on a mark, not on the paper between marks (local change 88)', () => {
  const { dispose, shape, store } = square([
    { at: [1.5, 0.4], id: 'p', shape: 'rect', type: 'point' },
    { at: [1.5, -0.4], id: 'q', shape: 'rect', type: 'point' },
  ]);
  const hit = (x: number, y: number) =>
    shapeMarksPainter.hit?.(shape, [x, y], 1);
  // P's dot at (200, 10) from the top left; between P and Q, nothing.
  expect(hit(202, 12)).toBe(true);
  expect(hit(200, 50)).toBe(false);
  store.transact(() =>
    writeElements(shape.marks as Y.Map<ElementEntry<ShapeMark>>, [
      ...markListOf(shape),
      { id: 's', points: ['p', 'q'], shape: 'rect', type: 'segment' },
    ])
  );
  expect(hit(200, 50)).toBe(true);
  dispose();
});
