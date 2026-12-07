import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { shape as drawShape } from '@blocksuite/affine/gfx/shape';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import { ShapeElementModel } from '@blocksuite/affine/model';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { expect, it } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { inMarkOrder } from '@/features/graph/shapeKinds';
import { boardFirstState } from './boardFirstState';
import { unknownStore } from './boardUnknown';
import { isPolygonCorners, regularPolygon } from './polygonShape';
import { openRoomStore } from './roomStore';

/* A Shapes polygon with its own corners (Epo 2026-12-06, N1): the regular one
 * the Shapes panel places, and BlockSuite's `polygon` shape type (vendored
 * local change 87) drawn, hit and kept by those corners, from a peer and
 * through Undo. */

it('builds a regular polygon on a flat bottom side, in mark order', () => {
  for (let sides = 3; sides <= 12; sides++) {
    const { corners, size } = regularPolygon(sides);
    expect(corners).toHaveLength(sides);
    // The bottom side's left end first, then its right end.
    expect(corners[0]).toEqual([expect.any(Number), 1]);
    expect(corners[1][1]).toBe(1);
    expect(corners[1][0]).toBeGreaterThan(corners[0][0]);
    // As the marks count corners: BlockSuite's clockwise order, turned.
    expect(inMarkOrder([...corners].reverse())).toEqual(corners);
    expect(isPolygonCorners(corners)).toBe(true);
    expect(size[1]).toBe(100);
  }
  expect(regularPolygon(4)).toEqual({
    corners: [
      [0, 1],
      [1, 1],
      [1, 0],
      [0, 0],
    ],
    size: [100, 100],
  });
  // An octagon is as wide as it is high; a hexagon on a side is wider.
  expect(regularPolygon(8).size).toEqual([100, 100]);
  expect(regularPolygon(6).size).toEqual([115, 100]);
});

it('takes 3 to 12 corners, each within its box', () => {
  expect(isPolygonCorners(regularPolygon(3).corners)).toBe(true);
  expect(isPolygonCorners(regularPolygon(12).corners)).toBe(true);
  expect(
    isPolygonCorners([
      [0, 1],
      [1, 1],
      [0.5, 0],
    ])
  ).toBe(true);
});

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

const TRIANGLE: [number, number][] = [
  [0, 1],
  [1, 1],
  [0.25, 0],
];

/** Where the board's renderer puts the shape's outline. */
function outlineOf(model: ShapeElementModel) {
  const path: number[][] = [];
  const ctx = new Proxy(
    {},
    {
      get: (_, key) =>
        key === 'moveTo' || key === 'lineTo'
          ? (x: number, y: number) => path.push([x, y])
          : () => undefined,
      set: () => true,
    }
  ) as CanvasRenderingContext2D;
  const matrix = {
    rotateSelf: () => matrix,
    translateSelf: () => matrix,
  } as unknown as DOMMatrix;
  const renderer = { getColorValue: () => '#000' };
  drawShape(
    model,
    ctx,
    matrix,
    renderer as unknown as Parameters<typeof drawShape>[3],
    {} as Parameters<typeof drawShape>[4],
    { h: 100, w: 100, x: 0, y: 0 }
  );
  return path;
}

it('draws and hits a shape turned into a polygon, in a peer too, and puts it back on Undo', () => {
  const [a, b] = [tab(), tab()];
  const sync = () =>
    Y.applyUpdate(
      b.doc,
      Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)),
      'room'
    );
  const id = a.surface.addElement({
    filled: true,
    shapeType: 'rect',
    strokeWidth: 0,
    type: 'shape',
    xywh: '[0,0,100,100]',
  });
  sync();
  const heard: string[] = [];
  b.surface.elementUpdated.subscribe(({ id: updated, props }) =>
    heard.push(...(updated === id ? Object.keys(props) : []))
  );

  a.store.captureSync();
  a.surface.updateElement(id, {
    corners: TRIANGLE,
    shapeType: 'polygon',
    xywh: '[0,0,100,100]',
  });
  sync();
  expect(heard).toEqual(expect.arrayContaining(['corners', 'shapeType']));
  for (const { surface } of [a, b]) {
    const shape = surface.getElementById(id);
    if (!(shape instanceof ShapeElementModel)) throw new Error('no shape');
    expect(outlineOf(shape)).toEqual([
      [0, 100],
      [100, 100],
      [25, 0],
    ]);
    // Inside the triangle, then in its box's top right corner past it.
    expect(shape.includesPoint(30, 60, { zoom: 1 })).toBe(true);
    expect(shape.includesPoint(90, 10, { zoom: 1 })).toBe(false);
  }

  a.store.undo();
  const shape = a.surface.getElementById(id) as ShapeElementModel;
  expect(shape.shapeType).toBe('rect');
  expect(shape.corners).toBeUndefined();
  expect(shape.includesPoint(90, 10, { zoom: 1 })).toBe(true);
  a.dispose();
  b.dispose();
});
