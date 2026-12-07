import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import type { XYWH } from '@blocksuite/affine/global/gfx';
import { ShapeElementModel } from '@blocksuite/affine/model';
import { getSelectedRect } from '@blocksuite/affine/shared/utils';
import { BlockStdScope } from '@blocksuite/affine/std';
import {
  boxInFigure,
  figureOf,
  GfxControllerIdentifier,
} from '@blocksuite/affine/std/gfx';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { boardFirstState } from './boardFirstState';
import { openRoomStore } from './roomStore';

/* A shape's figure (vendored local change 89): its box with the box its marks
 * reach (`shapeMarksPainter.extent`), which the selection box, the grid and
 * resizing take as the shape, and a press on a mark (`shapeMarksPainter.hit`)
 * takes it. */

const stores = new StoreExtensionManager([
  RootStoreExtension,
  SurfaceStoreExtension,
  ShapeStoreExtension,
]);

/** Marks reaching 60 past the box's left side, in its unrotated frame. */
const LEFT: XYWH = [-60, 20, 40, 40];
/** A mark drawn in that box, at (-40, 40). */
const onMark = ([x, y]: number[]) => Math.hypot(x + 40, y - 40) <= 4;

afterEach(() => {
  vi.unstubAllGlobals();
});

/** BlockSuite's DOMRect, which Node lacks. */
class Rect {
  readonly height: number;
  readonly width: number;
  readonly x: number;
  readonly y: number;
  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = x;
    this.y = y;
    this.width = width;
    this.height = height;
  }
}

/** A board with a 100 square shape at the origin, whose marks reach `reach`
 * while it holds any; without its grid, which measures a turned box with the
 * DOM's matrices. */
function board(grid = true) {
  // The std's keyboard listens on the document; BlockSuite's geometry
  // measures with DOMRect.
  vi.stubGlobal('document', parseHTML('<div></div>').document);
  vi.stubGlobal('DOMRect', Rect);
  const doc = new Y.Doc();
  Y.applyUpdate(doc, boardFirstState(), 'room');
  const { dispose, store } = openRoomStore({
    awareness: new Awareness(doc),
    blobs: { main: new MemoryBlobSource() },
    doc,
    id: 'cv_1',
    readonly: false,
    storeExtensions: stores.get('store'),
  });
  onTestFinished(dispose);
  const std = new BlockStdScope({ extensions: [], store });
  const gfx = std.get(GfxControllerIdentifier);
  if (grid) gfx.grid.mounted();
  gfx.layer.mounted();
  gfx.selection.mounted();
  onTestFinished(() => {
    gfx.grid.unmounted();
    gfx.layer.unmounted();
  });
  const surface = store.getModelsByFlavour(
    'affine:surface'
  )[0] as SurfaceBlockModel;
  const id = surface.addElement({
    shapeType: 'rect',
    type: 'shape',
    xywh: '[0,0,100,100]',
  });
  const shape = surface.getElementById(id);
  if (!(shape instanceof ShapeElementModel)) throw new Error('no shape');

  const reach: { box: XYWH | null } = { box: LEFT };
  const before = { ...shapeMarksPainter };
  shapeMarksPainter.extent = (model) => (model === shape ? reach.box : null);
  shapeMarksPainter.hit = (model, point) => model === shape && onMark(point);
  onTestFinished(() => {
    shapeMarksPainter.extent = before.extent;
    shapeMarksPainter.hit = before.hit;
  });
  let marks = 0;
  /** A mark more on the shape, as the board writes one. */
  const mark = () =>
    store.transact(() => shape.marks?.set(`m${marks++}`, { type: 'point' }));
  /** Whether the grid has the shape around a point. */
  const found = (x: number, y: number) =>
    gfx.grid.search({ h: 4, w: 4, x: x - 2, y: y - 2 }).includes(shape);
  return { found, gfx, mark, reach, shape };
}

it("takes a marked shape's figure as its bound and selection box, and a press on a mark as one on it", () => {
  const { found, gfx, mark, shape } = board();
  expect(figureOf(shape)).toBe(shape);
  expect(found(-40, 40)).toBe(false);

  mark();
  expect(shape.elementBound.toXYWH()).toEqual([-60, 0, 160, 100]);
  gfx.selection.set({ editing: false, elements: [shape.id] });
  expect(gfx.selection.selectedBound.toXYWH()).toEqual([-60, 0, 160, 100]);
  const rect = getSelectedRect([shape], true);
  expect([rect.x, rect.y, rect.width, rect.height]).toEqual([-60, 0, 160, 100]);
  // The text editors keep the shape's own box.
  expect(getSelectedRect([shape]).width).toBe(100);
  // On a mark past the outline, not on the paper between the marks.
  expect(shape.includesPoint(-40, 40, { zoom: 1 })).toBe(true);
  expect(shape.includesPoint(-55, 25, { zoom: 1 })).toBe(false);
  expect(found(-40, 40)).toBe(true);
});

it('turns the figure with the shape', () => {
  const { mark, shape } = board(false);
  mark();
  shape.surface.updateElement(shape.id, { rotate: 180 });
  // Turned half round, the marks reach past the right side.
  const { h, rotate, w, x, y } = figureOf(shape);
  expect([x, y, w, h].map((value) => Math.round(value) + 0)).toEqual([
    0, 0, 160, 100,
  ]);
  expect(rotate).toBe(180);
});

it('moves the shape in the grid when only its marks change', () => {
  const { found, mark, reach } = board();
  reach.box = null;
  mark();
  expect(found(-40, 40)).toBe(false);
  reach.box = LEFT;
  mark();
  expect(found(-40, 40)).toBe(true);
});

it('keeps the box in its place as its figure scales', () => {
  const { mark, shape } = board();
  mark();
  const from = figureOf(shape);
  // The left handle drags the figure to twice its width.
  const to = { h: 100, w: 320, x: -220, y: 0 };
  expect(boxInFigure(shape, from, to, 2, 1, 0)).toEqual({
    h: 100,
    rotate: 0,
    w: 200,
    x: -100,
    y: 0,
  });
});
