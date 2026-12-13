import { RootStoreExtension } from '@blocksuite/affine/blocks/root/store';
import type { SurfaceBlockModel } from '@blocksuite/affine/blocks/surface';
import { SurfaceStoreExtension } from '@blocksuite/affine/blocks/surface/store';
import { StoreExtensionManager } from '@blocksuite/affine/ext-loader';
import { shapeMarksPainter } from '@blocksuite/affine/gfx/shape';
import { ShapeStoreExtension } from '@blocksuite/affine/gfx/shape/store';
import { Bound } from '@blocksuite/affine/global/gfx';
import { ShapeElementModel, shapeMarksReach } from '@blocksuite/affine/model';
import type { GfxController } from '@blocksuite/affine/std/gfx';
import type { Store } from '@blocksuite/affine/store';
import { MemoryBlobSource } from '@blocksuite/affine/sync';
import { expect, it, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { userToast } from '@/components/ui/userToast';
import { type ElementEntry, writeElements } from '@/features/graph/keyed';
import type { Vec } from '@/features/graph/model';
import { m } from '@/i18n';
import { boardEditorSession } from './boardEditorShell';
import { boardFirstState } from './boardFirstState';
import { writesOf } from './boardFull';
import { draggedCorners, markListOf, shapeBinding } from './boardShapeMarks';
import { unknownStore } from './boardUnknown';
import { openRoomStore } from './roomStore';
import { type MarkedShape, markTypeOf, type ShapeMark } from './shapeMarks';

/* A shape's marks between two tabs and through Undo (Epo 2026-12-06, N1):
 * the map comes with the shape, a peer's is observed (vendored local change
 * 86), so either tab reads and redraws every mark. */

vi.mock('@/components/ui/userToast', () => ({ userToast: vi.fn() }));

const stores = new StoreExtensionManager([
  RootStoreExtension,
  SurfaceStoreExtension,
  ShapeStoreExtension,
]);

/** A tab on the board, as Yjs client `client` if given: of two edits to
 * one entry at once, the higher client's wins. */
function tab(client?: number) {
  const doc = new Y.Doc();
  if (client !== undefined) doc.clientID = client;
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
 * `props`; as Yjs `clients` if given. */
function twoTabs(
  props: Record<string, unknown> = {
    shapeType: 'ellipse',
    xywh: '[0,0,100,100]',
  },
  clients: [number?, number?] = []
) {
  const [a, b] = [tab(clients[0]), tab(clients[1])];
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

it('previews a perpendicular during a stretch and shares its new foot and size as one undo step', () => {
  const { shapes, stores, write, dispose, sync } = twoTabs({
    shapeType: 'rect',
    strokeWidth: 0,
    xywh: '[0,0,100,100]',
  });
  const shape = shapes[0];
  write(0, [
    {
      at: [0, 0],
      id: 'H',
      rule: { from: 'rect-3', kind: 'foot', of: ['rect-0', 'rect-2'] },
      shape: 'rect',
      type: 'point',
    },
  ]);
  sync();
  stores[0].captureSync();
  const target = new Bound(0, 0, 200, 100);
  expect(writesOf([shape], 'resize', () => [])).toMatchObject({
    elements: 2,
    values: 2,
  });
  shape.stash('xywh');
  expect(shapeMarksReach.resize?.(shape, target, false)).toBe(true);
  shape.xywh = target.serialize();
  expect(shapeMarksPainter.hit?.(shape, [40, 80], 1)).toBe(true);
  expect(markListOf(shape)[0]).toMatchObject({ at: [0, 0] });
  stores[0].transact(() => {
    expect(shapeMarksReach.resize?.(shape, target, true)).toBe(true);
    shape.pop('xywh');
  });
  sync();
  expect(shapes[1].xywh).toBe(target.serialize());
  expect(markListOf(shapes[1])[0]).toMatchObject({ at: [-0.3, -0.3] });
  stores[0].undo();
  sync();
  expect(shapes[1].xywh).toBe('[0,0,100,100]');
  expect(markListOf(shapes[1])[0]).toMatchObject({ at: [0, 0] });
  dispose();
});

it('stops a stretch before the projected foot would be clipped', () => {
  const { shape, dispose } = square([
    { at: [0, 0], id: 'A', shape: 'rect', type: 'point' },
    { at: [0.04, 0.4], id: 'B', shape: 'rect', type: 'point' },
    { at: [0.9, 0], id: 'P', shape: 'rect', type: 'point' },
    {
      at: [0.008_911, 0.089_109],
      id: 'H',
      rule: { from: 'P', kind: 'foot', of: ['A', 'B'] },
      shape: 'rect',
      type: 'point',
    },
  ]);
  const narrow = new Bound(0, 0, 200, 10);
  expect(shapeMarksReach.resize?.(shape, narrow, false)).toBe(false);
  expect(shapeMarksReach.resize?.(shape, narrow, true)).toBe(false);
  expect(markListOf(shape)[3]).toMatchObject({ at: [0.008_911, 0.089_109] });
  dispose();
});

const ids = (shape: ShapeElementModel) => markListOf(shape).map(({ id }) => id);
/** Every microtask run: a step's end. */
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
  const markType = () =>
    markTypeOf({
      corners: shape.corners,
      from: shape.from,
      shapeType: shape.shapeType as MarkedShape,
    });
  const held = { markType: markType(), model: shape };
  const binding = shapeBinding(
    gfx,
    held,
    {
      catching: [],
      hold: {
        fixed: () => false,
        keep: () => undefined,
        outline: () => [],
        own: () => false,
        still: () => false,
        tools: [],
      },
      outline: [],
      shifted: (by) => shifts.push(by),
      stroke: { ink: '#000', width: 1 },
    },
    session.write
  );
  surface.elementUpdated.subscribe(({ id }) => {
    if (id !== shape.id) return;
    held.markType = markType();
    binding.moved();
  });
  binding.read();
  return { binding, session, shifts };
}

it('makes a dragged square a polygon from it, sharing its marks on the box they were made on (F1)', () => {
  const { dispose, shape } = square([
    // Free, at the box's top middle.
    { at: [0, 0.5], id: 'f', shape: 'rect', type: 'point' },
    // Left from an earlier life as a polygon: kept, hidden.
    { at: [0, 0], id: 'old', shape: 'polygon', type: 'point' },
  ]);
  // Corner 2 (top right, at (50, 50) in the frame) out to (150, 50): the
  // square is the left half of the polygon.
  expect(draggedCorners(shape, new Map([[2, [150, 50]]]))).toEqual({
    corners: [
      [0, 1],
      [0.5, 1],
      [1, 0],
      [0, 0],
    ],
    from: 'rect',
    hidden: 1,
    marksFrame: [-0.25, 0, 0.5, 1],
    xywh: '[0,0,200,100]',
  });
  dispose();
});

it("names each ready-made corner by its own letter while it is free, whatever another's name (Epo 2026-12-07)", () => {
  // Corner A stored with no name, corner C stored as B.
  const { dispose, shape, store, surface } = square([
    { at: 0, id: 'rect-0', shape: 'rect', type: 'point' },
    { at: 2, id: 'rect-2', name: 'B', shape: 'rect', type: 'point' },
  ]);
  const shown = editorOn(store, surface, shape).binding.read()?.block;
  const elements = shown?.type === 'graph' ? shown.elements : [];
  const nameOf = (id: string) =>
    elements.find((element) => element.id === id && element.type === 'point');
  expect(nameOf('rect-1')).toMatchObject({ name: 'A' });
  expect(nameOf('rect-3')).toMatchObject({ name: 'D' });
  dispose();
});

it('shows a corner without its dot and keeps it so, Show dot giving it one, a centre keeping its dot (Epo 2026-12-07)', () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding } = editorOn(store, surface, shape);
  const shown = () => {
    const block = binding.read()?.block;
    return block?.type === 'graph' ? block.elements : [];
  };
  const corner = shown().find(({ id }) => id === 'rect-0');
  expect(corner).toMatchObject({ dotless: true, name: 'A' });
  binding.keep('rect-0');
  expect(markListOf(shape)).toEqual([
    {
      at: 0,
      dotless: true,
      id: 'rect-0',
      name: 'A',
      shape: 'rect',
      type: 'point',
    },
  ]);
  if (corner?.type !== 'point') throw new Error('no corner');
  const { dotless: _, ...dotted } = corner;
  binding.setElement(dotted);
  expect(markListOf(shape)).toEqual([
    { at: 0, id: 'rect-0', name: 'A', shape: 'rect', type: 'point' },
  ]);
  // A segment on two corners keeps the one not stored yet dotless too.
  binding.setElement({
    id: 's',
    points: ['rect-0', 'rect-1'],
    type: 'segment',
  });
  expect(markListOf(shape).find(({ id }) => id === 'rect-1')).toEqual({
    at: 1,
    dotless: true,
    id: 'rect-1',
    name: 'B',
    shape: 'rect',
    type: 'point',
  });
  dispose();

  const circle = twoTabs();
  const centre = editorOn(
    circle.stores[0],
    circle.surfaces[0],
    circle.shapes[0]
  ).binding.read()?.block;
  expect(
    centre?.type === 'graph' &&
      centre.elements.find(({ id }) => id === 'ellipse-o')
  ).toEqual({ coords: [0, 0], id: 'ellipse-o', name: 'O', type: 'point' });
  circle.dispose();
});

it("keeps every mark through a conversion, the square's on the polygon's corners by index", async () => {
  const { dispose, shape, store, surface } = square([
    { at: 0, id: 'rect-0', name: 'P', shape: 'rect', type: 'point' },
    // The same corner from an earlier life as a polygon.
    { at: 0, id: 'polygon-0', name: 'Q', shape: 'polygon', type: 'point' },
  ]);
  const { binding } = editorOn(store, surface, shape);
  // Corner B out by 30: a polygon 130 wide, its middle 15 on.
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  expect(shape).toMatchObject({ from: 'rect', shapeType: 'polygon' });
  expect(ids(shape)).toEqual(['rect-0', 'polygon-0']);
  const shown = binding.read()?.block;
  const elements = shown?.type === 'graph' ? shown.elements : [];
  expect(elements.find(({ id }) => id === 'rect-0')).toMatchObject({
    coords: [-65, -50],
    name: 'P',
  });
  expect(elements.some(({ id }) => id === 'polygon-0')).toBe(false);
  // A second drag keeps what it was made from.
  binding.setElement({ coords: [35, 60], id: 'rect-2', type: 'point' });
  await settled();
  expect(shape.from).toBe('rect');
  expect(ids(shape)).toEqual(['rect-0', 'polygon-0']);
  dispose();
});

it("stops a corner where the marks' box would leave its bounds, and keeps none with no mark on it", () => {
  /** The width and marks' box a drag of both right corners to `x` gives. */
  const drag = (shape: ShapeElementModel, x: number) => {
    const next = draggedCorners(
      shape,
      new Map<number, Vec>([
        [1, [x, -50]],
        [2, [x, 50]],
      ])
    );
    const [left, , width] = JSON.parse(next?.xywh ?? '[]') as number[];
    expect(left).toBe(0);
    return { frame: next?.marksFrame, width };
  };
  const placed = square([
    { at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' },
  ]);
  // In to 20 wide: the square would be five times the polygon, past four.
  const squashed = drag(placed.shape, -30);
  expect(squashed.width).toBeCloseTo(25, 3);
  expect(squashed.frame?.[2]).toBeCloseTo(4, 3);
  // Out to 1,000 wide: a tenth, short of a quarter.
  const grown = drag(placed.shape, 950);
  expect(grown.width).toBeCloseTo(400, 3);
  expect(grown.frame?.[2]).toBeCloseTo(0.25, 3);
  placed.dispose();
  const bare = square([]);
  expect(drag(bare.shape, -30)).toEqual({ frame: undefined, width: 20 });
  expect(drag(bare.shape, 950)).toEqual({ frame: undefined, width: 1000 });
  bare.dispose();
});

it('places a new free point anywhere within two boxes of a dragged polygon', async () => {
  /** Where the editor draws a point placed at `x` on the square dragged out
   * to 300 wide, its right corners at 250. */
  const placedOn = async (marks: ShapeMark[], x: number) => {
    const { dispose, shape, store, surface } = square(marks);
    const { binding } = editorOn(store, surface, shape);
    binding.setElement({ coords: [250, -50], id: 'rect-1', type: 'point' });
    binding.setElement({ coords: [250, 50], id: 'rect-2', type: 'point' });
    await settled();
    expect(shape.xywh).toBe('[0,0,300,100]');
    binding.setElement({ coords: [x, 0], id: 'g', type: 'point' });
    await settled();
    const shown = binding.read()?.block;
    const g = (shown?.type === 'graph' ? shown.elements : []).find(
      ({ id }) => id === 'g'
    );
    dispose();
    return g?.type === 'point' ? g.coords : null;
  };
  const at = (x: number) => [expect.closeTo(x, 3), 0];
  // With F on the square's box, a third of the polygon's.
  const f: ShapeMark = { at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' };
  expect(await placedOn([f], 120)).toEqual(at(120));
  expect(await placedOn([f], -580)).toEqual(at(-580));
  // Two boxes out at most.
  expect(await placedOn([f], 1000)).toEqual(at(600));
  // With no mark, on the polygon's own box.
  expect(await placedOn([], 120)).toEqual(at(120));
});

it('keeps free marks in place through a second drag, and with the box through a resize', async () => {
  // F at the right side's middle: 100 from the box's left.
  const { dispose, shape, store, surface } = square([
    { at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' },
  ]);
  const before = markListOf(shape);
  const { binding, session } = editorOn(store, surface, shape);
  const reach = () => shapeMarksPainter.extent?.(shape)?.[0];
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  expect(reach()).toBeCloseTo(100, 3);
  const once = shape.marksFrame;
  // Corner C, now at (35, 50), out to (85, 50): 150 wide from the same left.
  binding.setElement({ coords: [85, 50], id: 'rect-2', type: 'point' });
  await settled();
  expect(shape.xywh).toBe('[0,0,150,100]');
  expect(reach()).toBeCloseTo(100, 3);
  expect(markListOf(shape)).toBe(before);
  session.history.undo();
  expect(shape.marksFrame).toEqual(once);
  // Twice as wide: F with it, 200 from the left.
  surface.updateElement(shape.id, { xywh: '[0,0,260,100]' });
  expect(reach()).toBeCloseTo(200, 3);
  dispose();
});

it('tells how many marks of an earlier life as a polygon a drag keeps hidden, once', async () => {
  const { dispose, shape, store, surface } = square([
    { at: [0, 0], id: 'p', shape: 'polygon', type: 'point' },
    { at: 1, id: 'polygon-1', shape: 'polygon', type: 'point' },
    { at: [0, 0], id: 'r', shape: 'rect', type: 'point' },
    { at: 'centre', id: 'ellipse-o', shape: 'ellipse', type: 'point' },
  ]);
  vi.mocked(userToast).mockClear();
  const { binding } = editorOn(store, surface, shape);
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  binding.setElement({ coords: [-60, 50], id: 'rect-3', type: 'point' });
  await settled();
  expect(vi.mocked(userToast).mock.calls).toEqual([
    [{ title: m.drawing_board_shape_marks_hidden({ count: 2 }) }],
  ]);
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
  // The type, corners, what it was made from and its marks' box, together.
  expect(shape).toMatchObject({
    corners: undefined,
    from: undefined,
    marksFrame: undefined,
    shapeType: 'rect',
  });
  expect(markListOf(shape)).toMatchObject([
    { at: [0, 0], id: 'e' },
    { at: [0, 0.2], id: 'd' },
  ]);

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
  // Corner B a pixel right, then on, its frame refitted half a pixel on.
  binding.setElement({ coords: [51, -50], id: 'rect-1', type: 'point' });
  await settled();
  binding.setElement(
    { coords: [51.5, -50], id: 'rect-1', type: 'point' },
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

it('drops a tool step begun before a type was picked in the toolbar', async () => {
  const { dispose, shape, store, surface } = square([]);
  const { binding } = editorOn(store, surface, shape);
  surface.updateElement(shape.id, { shapeType: 'triangle' });
  await settled();
  // A segment from the square's corner A, picked before, to a new point.
  binding.setElement({ coords: [0, 10], id: 'f', type: 'point' });
  binding.setElement({ id: 's', points: ['rect-0', 'f'], type: 'segment' });
  await settled();
  expect(ids(shape)).toEqual([]);
  dispose();
});

it("draws and edits a peer's late square marks on the polygon it became, with no editor open", async () => {
  const { dispose, shapes, stores, surfaces, sync, write } = twoTabs({
    shapeType: 'rect',
    strokeWidth: 0,
    xywh: '[0,0,100,100]',
  });
  // E, near the top middle, keeps the square's box as the marks' box.
  const e: ShapeMark = { at: [0, 0.4], id: 'e', shape: 'rect', type: 'point' };
  write(0, [e]);
  sync();
  // Made offline on the square as the first tab drags corner B out by 30.
  write(1, [
    e,
    { id: 's', points: ['rect-0', 'rect-2'], shape: 'rect', type: 'segment' },
    { at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' },
  ]);
  const { binding } = editorOn(stores[0], surfaces[0], shapes[0]);
  binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  sync();
  // The peer's board: F where the peer put it, 100 from the polygon's left
  // as from the square's (E at 50), and the segment from corner A at
  // (0, 100) to corner C at (100, 0).
  expect(shapes[1]).toMatchObject({ from: 'rect', xywh: '[0,0,130,100]' });
  const [left, top, width] = shapeMarksPainter.extent?.(shapes[1]) ?? [];
  expect([left, top, width]).toEqual([
    expect.closeTo(50, 3),
    10,
    expect.closeTo(50, 3),
  ]);
  expect(shapeMarksPainter.hit?.(shapes[1], [50, 50], 1)).toBe(true);
  // The peer's editor shows and edits them.
  const peer = editorOn(stores[1], surfaces[1], shapes[1]);
  const shown = peer.binding.read()?.block;
  const elements = shown?.type === 'graph' ? shown.elements : [];
  const coordsOf = (id: string) => {
    const element = elements.find((each) => each.id === id);
    return element?.type === 'point' ? element.coords : [];
  };
  expect(coordsOf('rect-0')).toEqual([-65, -50]);
  expect(coordsOf('rect-2')[0]).toBeCloseTo(35, 3);
  expect(elements).toContainEqual({
    id: 's',
    points: ['rect-0', 'rect-2'],
    type: 'segment',
  });
  // To the polygon's middle: 15 left of the square's.
  peer.binding.setElement({ coords: [0, 10], id: 'f', type: 'point' });
  await settled();
  const f = markListOf(shapes[1]).find(({ id }) => id === 'f');
  expect(f).toMatchObject({ shape: 'rect', type: 'point' });
  expect(f?.type === 'point' && f.at).toEqual([
    expect.closeTo(0.15, 4),
    expect.closeTo(0.1, 4),
  ]);
  dispose();
});

it("keeps a peer's later drag whole through an Undo of an earlier one", async () => {
  const { dispose, shapes, stores, surfaces, sync, write } = twoTabs({
    shapeType: 'rect',
    strokeWidth: 0,
    xywh: '[0,0,100,100]',
  });
  write(0, [{ at: [0.5, 0], id: 'f', shape: 'rect', type: 'point' }]);
  sync();
  const first = editorOn(stores[0], surfaces[0], shapes[0]);
  first.binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
  await settled();
  sync();
  const later = editorOn(stores[1], surfaces[1], shapes[1]);
  later.binding.setElement({ coords: [-60, 60], id: 'rect-3', type: 'point' });
  await settled();
  sync();
  first.session.history.undo();
  sync();
  for (const shape of shapes) {
    expect(shape).toMatchObject({ from: 'rect', shapeType: 'polygon' });
    expect(shapeMarksPainter.extent?.(shape)).not.toBeNull();
  }
  dispose();
});

for (const clients of [
  [1, 2],
  [2, 1],
] as const)
  it(`keeps a peer's rename of a free point made during a conversion (clients ${clients})`, async () => {
    const { dispose, shapes, stores, surfaces, sync, write } = twoTabs(
      { shapeType: 'rect', strokeWidth: 0, xywh: '[0,0,100,100]' },
      [...clients]
    );
    const f = (name: string): ShapeMark => ({
      at: [0.5, 0],
      id: 'f',
      name,
      shape: 'rect',
      type: 'point',
    });
    write(0, [f('F')]);
    sync();
    const { binding } = editorOn(stores[0], surfaces[0], shapes[0]);
    binding.setElement({ coords: [80, -50], id: 'rect-1', type: 'point' });
    write(1, [f('G')]);
    await settled();
    sync();
    for (const shape of shapes) {
      expect(shape.shapeType).toBe('polygon');
      expect(markListOf(shape)).toEqual([f('G')]);
    }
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

it('takes a press on a mark, not on the paper between marks (local change 89)', () => {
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
