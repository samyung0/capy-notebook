import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import { ShapeElementModel } from '@blocksuite/affine/model';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type ElementEntry, writeElements } from '@/features/graph/keyed';
import { boardFirstState } from './boardFirstState';
import { draggedCorners, markListOf } from './boardShapeMarks';
import { unknownStore } from './boardUnknown';
import { openRoomStore } from './roomStore';
import type { ShapeMark } from './shapeMarks';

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

/** Two tabs holding one circle `a` put down. */
function twoTabs() {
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
  const id = a.surface.addElement({
    shapeType: 'ellipse',
    type: 'shape',
    xywh: '[0,0,100,100]',
  });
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
  return { dispose, shape };
}

it('makes a dragged square a polygon of its own corners, its marks staying put (F1)', () => {
  const { dispose, shape } = square([
    { at: 2, id: 'rect-2', name: 'C', shape: 'rect', type: 'point' },
    // Free, at the box's top middle.
    { at: [0, 0.5], id: 'f', shape: 'rect', type: 'point' },
    { id: 's', points: ['rect-0', 'f'], shape: 'rect', type: 'segment' },
    // Left from an earlier life as a polygon: replaced.
    { at: [0, 0], id: 'old', shape: 'polygon', type: 'point' },
  ]);
  // Corner 2 (top right, at (50, 50) in the frame) out to (150, 50).
  const next = draggedCorners(shape, new Map([[2, [150, 50]]]));
  expect(next).toMatchObject({
    by: [50, 0],
    corners: [
      [0, 1],
      [0.5, 1],
      [1, 0],
      [0, 0],
    ],
    xywh: '[0,0,200,100]',
  });
  expect(next?.marks).toEqual([
    { at: 2, id: 'polygon-2', name: 'C', shape: 'polygon', type: 'point' },
    // Still at (0, 50) in the old frame: (−50, 50) in the new one.
    { at: [-0.25, 0.5], id: 'f', shape: 'polygon', type: 'point' },
    { id: 's', points: ['polygon-0', 'f'], shape: 'polygon', type: 'segment' },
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
