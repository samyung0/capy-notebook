import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import { ShapeElementModel } from '@blocksuite/affine/model';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { type ElementEntry, writeElements } from '@/features/graph/keyed';
import { boardFirstState } from './boardFirstState';
import { markListOf } from './boardShapeMarks';
import { unknownStore } from './boardUnknown';
import { openRoomStore } from './roomStore';
import type { ShapeMark } from './shapeMarks';

/* A shape's marks between two tabs (Epo 2026-12-06, N1): the map the first
 * mark brings is observed on the peer too (vendored local change 86), so the
 * peer reads and redraws every later mark. */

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

it("reads and redraws a peer's marks, from the first one on", () => {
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
  const [mine, theirs] = [a, b].map(({ surface }) => {
    const shape = surface.getElementById(id);
    if (!(shape instanceof ShapeElementModel)) throw new Error('no shape');
    return shape;
  });
  const heard: string[] = [];
  b.surface.elementUpdated.subscribe(({ id: updated, props }) =>
    heard.push(...(updated === id ? Object.keys(props) : []))
  );
  const write = (marks: ShapeMark[]) =>
    a.store.transact(() => {
      if (!mine.marks) mine.marks = new Y.Map();
      writeElements(mine.marks as Y.Map<ElementEntry<ShapeMark>>, marks);
    });
  const point: ShapeMark = { at: 90, id: 'p', shape: 'ellipse', type: 'point' };
  write([point]);
  sync();
  expect(markListOf(theirs)).toEqual([point]);
  heard.length = 0;
  const other: ShapeMark = { at: 0, id: 'q', shape: 'ellipse', type: 'point' };
  write([point, other]);
  sync();
  expect(heard).toContain('marks');
  expect(markListOf(theirs)).toEqual([point, other]);
  a.dispose();
  b.dispose();
});
